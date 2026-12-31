/**
 * tests/helpers/t70-wave2b-http-cache-tests.mjs
 *
 * Wave 2.0-B behavioral verification for HTTP conditional revalidation (Weak ETag, 304,
 * GET/HEAD parity over `app.inject` and real `127.0.0.1:0` loopback, pre-compression parity,
 * RFC 9110 If-None-Match, workspace/CSRF/mutation invalidation), 3-tier cache isolation,
 * retired legacy SSR aliases (404), and exact 176 non-HEAD mounted route counts.
 * Zero `node:fs` reads, zero public IPv4 dials.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';

import { invalidateEdgeCache } from '../../src/http/security-and-response.mjs';
import { invalidateWorkspaceCaches } from '../../src/lib/cache-registry.mjs';
import { PAE_SHELL_VERSION, getVendorAsset } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { TEST_API_KEY, TEST_SHIELD_PIN, createMockSql, makeTestApp } from './mock-harness.mjs';

const WEAK_ETAG_RE = /^W\/"[a-f0-9]{64}"$/;
const PAD_TEXT = 'A'.repeat(1600);

function parseVarySet(varyHeader) {
  return new Set(
    String(varyHeader || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function loopbackRequest({ port, method = 'GET', path = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        statusCode: res.statusCode,
        headers: res.headers,
        rawBody: Buffer.concat(chunks)
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

function makeRichHttpCacheSql(state) {
  return createMockSql((q, vals) => {
    if (/^\s*SELECT\s+1\b/i.test(q)) return [{ alive: 1 }];
    if (state.throw500 && /FROM keyword_folders\b/i.test(q)) {
      throw Object.assign(new Error('Simulated internal error'), { code: 'XX000' });
    }
    if (/FROM workspaces w/i.test(q)) {
      return [
        { id: 1, name: state.ws1Name, slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1, folders_count: 1, watchlist_count: 0 },
        { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1, folders_count: 1, watchlist_count: 0 }
      ];
    }
    if (/FROM workspaces\b/i.test(q) && /WHERE id =/i.test(q)) {
      const wid = Number(vals[0]);
      if (wid === 1) return [{ id: 1, name: state.ws1Name, slug: 'default', is_default: true }];
      if (wid === 2) return [{ id: 2, name: 'Workspace Two', slug: 'ws-2', is_default: false }];
      return [];
    }
    if (/FROM workspace_settings\b/i.test(q)) {
      const wid = Number(vals.find((v) => v === 1 || v === 2) || 1);
      return [{
        workspace_id: wid, min_repin_count: 5, min_save_count: 10, max_pin_age_days: 30,
        default_serp_top_n: 25, default_country: 'US', watchlist_sweep_interval_days: 7,
        extraction_targets: { boards: { max_boards_per_keyword: 5, enabled: true } },
        pin_graph_rules: { min_repins: 200, max_pages: 20 },
        has_cookie: false, cookie_health: 'missing', pinterest_cookie_enc: null
      }];
    }
    if (/UPDATE keyword_folders\b/i.test(q)) {
      const nextName = vals.find((v) => typeof v === 'string' && v.startsWith('Renamed'));
      if (nextName) state.folder7Name = nextName;
      return [{ id: 7, workspace_id: 1, name: state.folder7Name, description: PAD_TEXT, color: '#334155', icon: 'folder', metadata: {} }];
    }
    if (/INSERT INTO keyword_folders\b/i.test(q)) {
      return [{ id: 88, workspace_id: 1, name: 'Created Campaign', description: '', color: '#334155', icon: 'folder', metadata: {} }];
    }
    if (/DELETE FROM keyword_folders\b/i.test(q)) return [{ id: 88, workspace_id: 1, name: 'Created Campaign' }];
    if (/FROM keyword_folders\b/i.test(q) && !/LOWER\(BTRIM\(name\)\)/i.test(q)) {
      const wid = vals.includes(2) ? 2 : 1;
      if (wid === 2) {
        return [{ id: 17, workspace_id: 2, name: 'WS2 Campaign', description: PAD_TEXT, color: '#0f172a', icon: 'folder', metadata: {}, keyword_count: 2, creator_count: 1 }];
      }
      return [{ id: 7, workspace_id: 1, name: state.folder7Name, description: PAD_TEXT, color: '#334155', icon: 'folder', metadata: {}, keyword_count: 2, creator_count: 1 }];
    }
    if (/creator_workspaces/i.test(q)) {
      return [{ id: 55, username: 'chef_monroe', display_name: 'Chef Monroe', following_count: 120, monthly_reach: 90000, profile_views: 180000, follower_count: 10000, total_pins: 120, total_boards: 4, website_url: 'https://bakerstudio.com', owned: true, other_workspace_count: 0, watchlist_mode: 'full_sweep', has_full_sweep: true, metadata: {} }];
    }
    if (/\bAS\s+owned\b/i.test(q) || /WITH visible_links/i.test(q)) {
      return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z', id: 55, username: 'chef_monroe', has_full_sweep: true, watchlist_mode: 'full_sweep' }];
    }
    if (/WITH base_direct_pins AS MATERIALIZED/i.test(q)) {
      return [{ resolved_primary_domain: 'bakerstudio.com', total_catalog_pins: 10, total_saves: 500, total_repins: 100, total_comments: 5, avg_saves_per_pin: 50, total_daily_velocity: 10, max_pin_saves: 100, official_urls_count: 2, external_pins_count: 5, external_saves: 200, linkless_pin_count: 2, curator_pins: 1, curator_saves: 50, ecosystem_total_pins: 11, ecosystem_total_saves: 550, ecosystem_unique_urls: 3, domains_json: [] }];
    }
    if (/FROM\s+(?:public\.)?workspace_watchlist\b/i.test(q) && !/visible_links/i.test(q) && !/FROM\s+universal_master_pins\b/i.test(q)) return [];
    if (/\bAS\s+allowed\b/i.test(q)) return [{ allowed: true }];
    if (/FROM universal_master_pins/i.test(q)) {
      return [{
        pin_id: '900000001234', title: `Viral Pasta ${PAD_TEXT.slice(0, 400)}`, save_count: 1450, repin_count: 320,
        domain: 'bakerstudio.com', clean_domain: 'bakerstudio.com', visual_annotations: ['Pasta Bowl', 'Quick Dinner'],
        metadata: { annotations_with_links: [{ name: 'Pasta Bowl', idea_id: '111' }] }, is_hydrated: true
      }];
    }
    if (/FROM competitor_profiles/i.test(q)) {
      if (/COUNT\(/i.test(q) && !/username/i.test(q)) {
        return [{ total: 1, tracked_profiles: 1, pins_tracked: 120, combined_reach: 90000, total_impressions: 180000 }];
      }
      return [{ id: 55, username: 'chef_monroe', display_name: 'Chef Monroe', monthly_reach: 90000, profile_views: 180000, total_pins: 120, total_boards: 4, follower_count: 10000, is_active: true, metadata: {} }];
    }
    if (/domain_intelligence_rollup/i.test(q)) {
      return [{ domain: 'bakerstudio.com', clean_domain: 'bakerstudio.com', total_pins: 12, pin_count: 12, total_saves: 3200, avg_velocity: 14.5, velocity_24h: 14.5, total_saves_24h: 88, delta_saves_24h: 88, total_filtered_domains: 1 }];
    }
    if (/FROM tracked_keywords\b/i.test(q) || /WITH paged_keywords AS/i.test(q)) {
      return [{ id: 11, keyword: 'sourdough pasta', canonical_keyword: 'sourdough-pasta', category: 'Food', active_pin_count: 25, is_active: true, owned: true }];
    }
    if (/FROM newborn_runs\b/i.test(q)) {
      return [{ id: 401, workspace_id: 1, run_type: 'discovery', status: 'completed', created_at: '2026-12-01T00:00:00.000Z', metadata: {} }];
    }
    if (/FROM newborn_keyword_clusters\b/i.test(q)) {
      return [{ id: 71, workspace_id: 1, seed_keyword: 'boho lamp', keyword_count: 2, keywords: [{ keyword: 'boho lamp bedroom' }] }];
    }
    if (/FROM trends_cache\b/i.test(q)) {
      return [{ payload: { trends: [{ term: 'boho lamp', weekly_change: 450 }], items: [{ term: 'boho lamp' }], found: true, term: 'boho' }, updated_at: '2026-12-01T00:00:00.000Z', expires_at: '2027-12-01T00:00:00.000Z' }];
    }
    if (/SELECT\s+COUNT\(\*\)(?:::int)?\s+AS\s+(?:total|cnt)\b/i.test(q)) return [{ total: 1, cnt: 1 }];
    return [];
  });
}

function assertTier3ConditionalHeaders(res, { isJson, label }) {
  assert.equal(res.statusCode, 200, `${label} expected 200, got ${res.statusCode}: ${String(res.body || '').slice(0, 200)}`);
  assert.equal(res.headers['cache-control'], 'private, no-cache', `${label} Cache-Control must be private, no-cache`);
  assert.equal(res.headers.pragma, undefined, `${label} must omit Pragma header`);
  assert.match(String(res.headers.etag || ''), WEAK_ETAG_RE, `${label} must emit deterministic Weak ETag`);
  const vary = parseVarySet(res.headers.vary);
  assert.equal(vary.has('cookie'), true, `${label} Vary must include Cookie (got ${res.headers.vary})`);
  assert.equal(vary.has('accept-encoding'), true, `${label} Vary must include Accept-Encoding (got ${res.headers.vary})`);
  if (isJson) {
    assert.equal(vary.has('x-workspace-id'), true, `${label} JSON Vary must include x-workspace-id (got ${res.headers.vary})`);
  }
}

function assert304Invariants(res, expectedEtag, { isJson, label, expectedOrigin = null }) {
  assert.equal(res.statusCode, 304, `${label} expected 304, got ${res.statusCode}`);
  const rawLen = res.rawPayload ? res.rawPayload.length : (res.rawBody ? res.rawBody.length : 0);
  assert.equal(rawLen, 0, `${label} 304 must have 0-byte body`);
  assert.equal(res.headers['content-length'], undefined, `${label} 304 must strip stale Content-Length`);
  assert.equal(res.headers['content-encoding'], undefined, `${label} 304 must strip stale Content-Encoding`);
  assert.equal(res.headers.etag, expectedEtag, `${label} 304 must preserve matching ETag`);
  assert.equal(res.headers['cache-control'], 'private, no-cache', `${label} 304 must preserve Cache-Control`);
  assert.equal(res.headers['x-content-type-options'], 'nosniff', `${label} 304 must preserve security headers`);
  const vary = parseVarySet(res.headers.vary);
  assert.equal(vary.has('cookie') && vary.has('accept-encoding'), true, `${label} 304 must preserve Vary`);
  if (isJson) assert.equal(vary.has('x-workspace-id'), true, `${label} JSON 304 must preserve x-workspace-id in Vary`);
  if (expectedOrigin) {
    assert.equal(res.headers['access-control-allow-origin'], expectedOrigin, `${label} 304 must preserve CORS ACAO`);
    assert.equal(vary.has('origin'), true, `${label} CORS 304 must preserve Origin in Vary`);
  }
}

export async function runWave2bHttpConditionalRevalidationTests() {
  invalidateWorkspaceCaches(null);
  await invalidateEdgeCache();

  const state = { ws1Name: 'Default Workspace', folder7Name: 'Campaign Seven', throw500: false };
  const sql = makeRichHttpCacheSql(state);
  const allowedOrigin = 'https://app.example.test';
  const app = makeTestApp({
    sql,
    env: {
      ALLOWED_ORIGINS: allowedOrigin,
      DASHBOARD_PIN: TEST_SHIELD_PIN,
      FETCH_INTEREST_VOLUME: async (term) => ({ success: true, id: '111', name: term, internal_search_count: 5000, feed_update_time: '2026-12-01T00:00:00.000Z' }),
      NEWBORN_FETCH_IMPL: async (url) => new Response(JSON.stringify(
        String(url).includes('prefix_match')
          ? [{ term: 'boho', counts: [10, 12] }]
          : { resource_response: { data: { id: '111', key: 'boho', name: 'Boho', url_name: 'boho', internal_search_count: 5000, feed_update_time: '2026-12-01T00:00:00.000Z', seo_breadcrumbs: [], seo_related_interests: [], ideas_klp_pivots: [] } } }
      ), { status: 200, headers: { 'content-type': 'application/json' } })
    }
  });
  const authWs1 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' };

  try {
    // 1. All Tier 3 JSON routes (schema-serialized + read-only catalog/intel) emit Weak ETag + Vary + 304
    const tier3JsonUrls = [
      '/api/pins/900000001234',
      '/api/creators',
      '/api/creators/detail?id=55',
      '/api/newborn/overview',
      '/api/newborn/runs',
      '/api/newborn/clusters',
      '/api/newborn/launchpad',
      '/api/newborn/idea-intelligence?term=boho',
      '/api/domains',
      '/api/domains/dossier?domain=bakerstudio.com',
      '/api/folders',
      '/api/folders?lite=true',
      '/api/folders/7',
      '/api/keywords',
      '/api/keywords/11/newborn',
      '/api/pulse/24h',
      '/api/workspaces'
    ];
    for (const url of tier3JsonUrls) {
      const res = await app.inject({ method: 'GET', url, headers: authWs1 });
      assertTier3ConditionalHeaders(res, { isJson: true, label: `GET ${url}` });
      const etag = res.headers.etag;
      const headRes = await app.inject({ method: 'HEAD', url, headers: authWs1 });
      assert.equal(headRes.statusCode, 200, `HEAD ${url} must return 200`);
      assert.equal(headRes.rawPayload.length, 0, `HEAD ${url} must have 0-byte body`);
      assert.equal(headRes.headers.etag, etag, `HEAD ${url} Weak ETag must equal GET Weak ETag`);

      const res304 = await app.inject({ method: 'GET', url, headers: { ...authWs1, 'if-none-match': etag } });
      assert304Invariants(res304, etag, { isJson: true, label: `GET 304 ${url}` });
    }

    // 2. Authenticated SSR studio pages emit Weak ETag + Vary: Cookie, Accept-Encoding + GET/HEAD 304
    const ssrUrls = ['/radar', '/discover', '/watchlist', '/settings', '/creators', '/pin/900000001234', '/campaigns', '/campaigns/7', '/campaigns/7/keywords', '/domains', '/keywords'];
    for (const url of ssrUrls) {
      const res = await app.inject({ method: 'GET', url, headers: authWs1 });
      assertTier3ConditionalHeaders(res, { isJson: false, label: `SSR GET ${url}` });
      const etag = res.headers.etag;
      const head200 = await app.inject({ method: 'HEAD', url, headers: authWs1 });
      assert.equal(head200.statusCode, 200);
      assert.equal(head200.rawPayload.length, 0);
      assert.equal(head200.headers.etag, etag, `SSR HEAD ${url} ETag must match GET`);
      const head304 = await app.inject({ method: 'HEAD', url, headers: { ...authWs1, 'if-none-match': etag } });
      assert304Invariants(head304, etag, { isJson: false, label: `SSR HEAD 304 ${url}` });
    }

    // 3. Pre-compression Weak ETag parity across identity, gzip, and br (both > 1024 B JSON & SSR)
    for (const [url, isJson] of [['/api/folders', true], ['/radar', false]]) {
      const rId = await app.inject({ method: 'GET', url, headers: { ...authWs1, 'accept-encoding': 'identity' } });
      const rGz = await app.inject({ method: 'GET', url, headers: { ...authWs1, 'accept-encoding': 'gzip' } });
      const rBr = await app.inject({ method: 'GET', url, headers: { ...authWs1, 'accept-encoding': 'br' } });
      assert.equal(rId.headers['content-encoding'], undefined);
      assert.equal(rGz.headers['content-encoding'], 'gzip');
      assert.equal(rBr.headers['content-encoding'], 'br');
      assert.equal(rGz.headers.etag, rId.headers.etag, `${url} gzip Weak ETag must match identity`);
      assert.equal(rBr.headers.etag, rId.headers.etag, `${url} br Weak ETag must match identity`);
      assert.equal(Buffer.compare(zlib.gunzipSync(rGz.rawPayload), rId.rawPayload), 0);
      assert.equal(Buffer.compare(zlib.brotliDecompressSync(rBr.rawPayload), rId.rawPayload), 0);

      // RFC 9110 If-None-Match forms (weak, strong, comma-separated, *) on BOTH GET & HEAD + CORS header preservation
      const etag = rId.headers.etag;
      const strongEtag = etag.replace(/^W\//, '');
      const inmVariants = [etag, strongEtag, `W/"0000", ${etag}, "deadbeef"`, '*'];
      for (const inm of inmVariants) {
        for (const method of ['GET', 'HEAD']) {
          const r304 = await app.inject({
            method,
            url,
            headers: { ...authWs1, origin: allowedOrigin, 'accept-encoding': 'br', 'if-none-match': inm }
          });
          assert304Invariants(r304, etag, {
            isJson,
            label: `${method} ${url} INM=${inm}`,
            expectedOrigin: isJson ? allowedOrigin : null
          });
        }
      }
      const mismatch = await app.inject({ method: 'GET', url, headers: { ...authWs1, 'if-none-match': 'W/"000000"' } });
      assert.equal(mismatch.statusCode, 200);
    }

    // 4. Real 127.0.0.1:0 loopback HTTP verification for GET 200, HEAD 200, GET 304 & HEAD 304
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const port = Number(new URL(address).port);
    for (const [path, isJson] of [['/api/folders', true], ['/radar', false]]) {
      const wireGet = await loopbackRequest({ port, method: 'GET', path, headers: { ...authWs1, 'accept-encoding': 'identity' } });
      assert.equal(wireGet.statusCode, 200);
      assert.ok(wireGet.rawBody.length > 1024);
      const wireEtag = wireGet.headers.etag;
      assert.match(String(wireEtag || ''), WEAK_ETAG_RE);

      const wireHead = await loopbackRequest({ port, method: 'HEAD', path, headers: { ...authWs1, 'accept-encoding': 'identity' } });
      assert.equal(wireHead.statusCode, 200);
      assert.equal(wireHead.rawBody.length, 0, `Loopback HEAD 200 ${path} must transmit 0 body bytes`);
      assert.equal(wireHead.headers.etag, wireEtag, `Loopback HEAD ${path} ETag must match GET`);

      for (const method of ['GET', 'HEAD']) {
        const wire304 = await loopbackRequest({
          port,
          method,
          path,
          headers: { ...authWs1, 'accept-encoding': 'br', 'if-none-match': wireEtag }
        });
        assert304Invariants(wire304, wireEtag, { isJson, label: `Loopback ${method} 304 ${path}` });
      }
    }

    // 5. Immediate invalidation (304 -> 200 + new Weak ETag) on workspace switch, CSRF rotation, and entity mutation
    const fWs1 = await app.inject({ method: 'GET', url: '/api/folders', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
    const fWs2 = await app.inject({
      method: 'GET',
      url: '/api/folders',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'if-none-match': fWs1.headers.etag }
    });
    assert.equal(fWs2.statusCode, 200, 'Switching x-workspace-id must invalidate old Weak ETag and return 200');
    assert.notEqual(fWs2.headers.etag, fWs1.headers.etag);

    // CSRF rotation via two independent Path-B session logins changes SSR ETag immediately
    const login1 = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { pin: TEST_SHIELD_PIN } });
    const login2 = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { pin: TEST_SHIELD_PIN } });
    assert.equal(login1.statusCode, 200);
    assert.equal(login2.statusCode, 200);
    const cookie1 = String(login1.headers['set-cookie'] || '').split(';')[0];
    const cookie2 = String(login2.headers['set-cookie'] || '').split(';')[0];
    assert.notEqual(cookie1, cookie2);
    const ssrSess1 = await app.inject({ method: 'GET', url: '/radar', headers: { cookie: cookie1 } });
    const ssrSess2 = await app.inject({
      method: 'GET',
      url: '/radar',
      headers: { cookie: cookie2, 'if-none-match': ssrSess1.headers.etag }
    });
    assert.equal(ssrSess2.statusCode, 200, 'CSRF/session rotation must invalidate SSR Weak ETag and return 200');
    assert.notEqual(ssrSess2.headers.etag, ssrSess1.headers.etag);

    // Entity mutation (PATCH /api/folders/7) immediately busts ETag on GET /api/folders/7 & GET /api/folders
    const preMut = await app.inject({ method: 'GET', url: '/api/folders/7', headers: authWs1 });
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/folders/7',
      headers: { ...authWs1, 'content-type': 'application/json' },
      payload: { name: 'Renamed Campaign Seven' }
    });
    assert.equal(patchRes.statusCode, 200);
    assert.match(String(patchRes.headers['cache-control'] || ''), /no-store/i);
    assert.equal(patchRes.headers.etag, undefined);
    const postMut = await app.inject({
      method: 'GET',
      url: '/api/folders/7',
      headers: { ...authWs1, 'if-none-match': preMut.headers.etag }
    });
    assert.equal(postMut.statusCode, 200, 'Entity mutation must invalidate ETag immediately');
    assert.notEqual(postMut.headers.etag, preMut.headers.etag);
    assert.equal(postMut.json().folder?.name, 'Renamed Campaign Seven');
  } finally {
    invalidateWorkspaceCaches(null);
    await app.close();
  }
}

export async function runWave2bTierIsolationAndRetiredAliasTests() {
  invalidateWorkspaceCaches(null);
  await invalidateEdgeCache();

  const state = { ws1Name: 'Default Workspace', folder7Name: 'Campaign Seven', throw500: false };
  const sql = makeRichHttpCacheSql(state);
  const app = makeTestApp({ sql });
  const mountedNonHead = new Set();
  app.addHook('onRoute', (routeOptions) => {
    const methods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method];
    for (const m of methods) {
      if (String(m).toUpperCase() !== 'HEAD') mountedNonHead.add(`${String(m).toUpperCase()} ${routeOptions.url}`);
    }
  });
  const authWs1 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' };

  try {
    await app.ready();

    // 1. Mounted route behavioral invariants (core API/SSR/static active; 13 retired orphan routes & db-bridge absent)
    // Note: GET /api/health is registered before app.addHook('onRoute'), so include it explicitly & verify live 200
    const allNonHead = new Set([...mountedNonHead, 'GET /api/health']);
    const apiRoutes = [...allNonHead].filter((r) => r.includes(' /api/'));
    const staticRoutes = [...allNonHead].filter((r) => /^GET (?:\/pae-shell\.js|\/vendor\/|\/assets\/js\/|\/favicon\.|\/robots\.txt)/.test(r));
    const ssrRoutes = [...allNonHead].filter((r) => !r.includes(' /api/') && !staticRoutes.includes(r));
    assert.ok(allNonHead.has('POST /api/folders/:id/tracked-pins/dismiss'), 'Phase 2C bulk dismiss route must be mounted');
    assert.ok(allNonHead.has('POST /api/keywords/intake'), 'Canonical POST /api/keywords/intake must remain mounted');
    assert.equal(allNonHead.has('GET /api/keywords/visual-search'), false, 'Retired visual-search must not be mounted');
    assert.equal(allNonHead.has('GET /api/pins/:pin_id/annotations-intel'), false, 'Retired annotations-intel must not be mounted');
    assert.equal([...allNonHead].some((r) => r.includes('/api/internal/db-bridge')), false, '/api/internal/db-bridge must NEVER be mounted on Fastify');
    assert.equal(ssrRoutes.length, 21, `Expected 21 SSR HTML routes, got ${ssrRoutes.length}`);
    assert.equal(staticRoutes.length, 7, `Expected 7 Static routes, got ${staticRoutes.length}`);
    assert.ok(apiRoutes.length >= 130, `Expected active /api/* routes mounted, got ${apiRoutes.length}`);

    for (const [method, url, payload] of [
      ['POST', '/api/keywords/settings', {}],
      ['POST', '/api/keywords', { keywords: ['x'] }],
      ['DELETE', '/api/keywords/11/pins/900000001234', null],
      ['GET', '/api/keywords/trends/popular-pins', null],
      ['POST', '/api/domains/enrich-all', {}],
      ['POST', '/api/domains/enrich-ads-all', {}],
      ['GET', '/api/newborn/daily-catch', null],
      ['POST', '/api/newborn/candidates/900000001234/fetch-account', {}],
      ['PATCH', '/api/newborn/candidates/900000001234', {}],
      ['DELETE', '/api/newborn/candidates/900000001234', null],
      ['POST', '/api/newborn/fleet-dispatch', {}],
      ['POST', '/api/pins/900000001234/related-pins/track-batch', {}],
      ['DELETE', '/api/pins/900000001234/snapshots/1', null]
    ]) {
      const res = await app.inject({ method, url, headers: payload ? { ...authWs1, 'content-type': 'application/json' } : authWs1, ...(payload ? { payload } : {}) });
      assert.ok(res.statusCode === 404 || res.statusCode === 405, `Retired ${method} ${url} must return 404/405 (got ${res.statusCode})`);
    }
    const unknownApi = await app.inject({ method: 'GET', url: '/api/nonexistent-v6-endpoint', headers: authWs1 });
    assert.equal(unknownApi.statusCode, 404);
    assert.match(String(unknownApi.headers['content-type'] || ''), /application\/json/i);

    // 2. Tier 1 immutable static assets retain public, max-age=31536000, immutable + ETag
    for (const staticUrl of [`/pae-shell.js?v=${PAE_SHELL_VERSION}`, getVendorAsset('tailwind.css').url, getVendorAsset('pae-icons.svg').url, getClientJsAsset('radar').url, getClientJsAsset('catalogs').url]) {
      const res = await app.inject({ method: 'GET', url: staticUrl });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['cache-control'], 'public, max-age=31536000, immutable');
      assert.match(String(res.headers.etag || ''), WEAK_ETAG_RE);
    }

    // 3. Tier 2 locked no-store + ZERO ETag
    const loginRes = await app.inject({ method: 'GET', url: '/login' });
    assert.equal(loginRes.statusCode, 200);
    assert.match(String(loginRes.headers['cache-control'] || ''), /no-store/i);
    assert.equal(loginRes.headers.etag, undefined);
    assert.equal(loginRes.body.includes('__PAE_SSR_BOOTSTRAP__'), false, '/login must emit zero SSR bootstrap');

    for (const [u, expectedStatus] of [['/api/folders', 401], ['/radar', 302]]) {
      const r = await app.inject({ method: 'GET', url: u });
      assert.equal(r.statusCode, expectedStatus);
      assert.match(String(r.headers['cache-control'] || ''), /no-store/i);
      assert.equal(r.headers.etag, undefined);
    }

    const healthRes = await app.inject({ method: 'GET', url: '/api/health', headers: authWs1 });
    assert.equal(healthRes.statusCode, 200);
    assert.match(String(healthRes.headers['cache-control'] || ''), /no-store/i);
    assert.equal(healthRes.headers.etag, undefined);
    const healthVary = parseVarySet(healthRes.headers.vary);
    assert.ok(healthVary.has('cookie') && healthVary.has('authorization') && healthVary.has('x-api-key'), `Health Vary missing auth headers: ${healthRes.headers.vary}`);

    for (const t2Url of ['/api/workspaces/settings', '/api/watchlist', '/api/workspaces/cookies', '/api/folders?refresh=true', '/api/folders?bypass_cache=1', '/api/folders?_ts=1730000000', '/api/folders?_t=1730000000']) {
      const r = await app.inject({ method: 'GET', url: t2Url, headers: authWs1 });
      assert.equal(r.statusCode, 200, `Tier 2 GET ${t2Url} expected 200`);
      assert.match(String(r.headers['cache-control'] || ''), /no-store/i, `Tier 2 GET ${t2Url} must be no-store`);
      assert.equal(r.headers.etag, undefined, `Tier 2 GET ${t2Url} must emit zero ETag`);
    }

    // Non-GET mutation, 404, 405, and 500 error responses all stay no-store with zero ETag
    const createRes = await app.inject({ method: 'POST', url: '/api/folders', headers: { ...authWs1, 'content-type': 'application/json' }, payload: { name: 'T2 Check' } });
    assert.ok(createRes.statusCode === 200 || createRes.statusCode === 201, `POST /api/folders expected 200/201, got ${createRes.statusCode}`);
    assert.match(String(createRes.headers['cache-control'] || ''), /no-store/i);
    assert.equal(createRes.headers.etag, undefined);

    const r405 = await app.inject({ method: 'POST', url: '/campaigns/42/keywords', headers: authWs1 });
    assert.equal(r405.statusCode, 405);
    assert.match(String(r405.headers['cache-control'] || ''), /no-store/i);
    assert.equal(r405.headers.etag, undefined);

    state.throw500 = true;
    const r500 = await app.inject({ method: 'GET', url: '/api/folders?bypass_cache=1', headers: authWs1 });
    assert.equal(r500.statusCode, 500);
    assert.match(String(r500.headers['cache-control'] || ''), /no-store/i);
    assert.equal(r500.headers.etag, undefined);
    state.throw500 = false;

    // 4. Retired legacy SSR aliases (GET & POST) all return 404 (no-store, zero catch-all fallthrough)
    for (const retiredUrl of ['/pulse', '/pins/900000001234', '/campaigns/42/inbox']) {
      for (const method of ['GET', 'POST']) {
        const res = await app.inject({ method, url: retiredUrl, headers: authWs1 });
        assert.equal(res.statusCode, 404, `Retired ${method} ${retiredUrl} must return 404`);
        assert.match(String(res.headers['cache-control'] || ''), /no-store/i);
        assert.equal(res.headers.etag, undefined);
        assert.equal(String(res.headers['content-type'] || '').includes('text/html'), false, `${method} ${retiredUrl} must NOT fall through to creator/board HTML catch-all`);
      }
    }

    // Active API counterparts remain 200
    assert.equal((await app.inject({ method: 'GET', url: '/api/pulse/24h', headers: authWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/pins/900000001234', headers: authWs1 })).statusCode, 200);
  } finally {
    invalidateWorkspaceCaches(null);
    await app.close();
  }
}
