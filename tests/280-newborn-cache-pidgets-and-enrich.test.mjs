/**
 * tests/280-newborn-cache-pidgets-and-enrich.test.mjs
 *
 * PR-17A Wave 1 behavioral tests (<= 490 NL, LF-only, 0 BOM, 0 node:fs, 0 public IPv4):
 * - 280.1: Global offline network guard (blocks non-loopback fetch/http/https, allows loopback + Unix socket)
 * - 280.2: GET /api/newborn/idea-intelligence 30s getCachedOrFetch hit/coalesce & deterministic stub
 * - 280.3: parsePidgetsPinRecord (repin_count ?? repins, alt_text, is_video, origin_pin_id)
 * - 280.4: surface-pidgets-pretriage flat DTO, deriveIsLinkless, <= 2 concurrency cap, shared needsSerialRecoveryProbe
 * - 280.5: POST /api/newborn/cluster/enrich Fleet 202 vs Direct <= 10 preserving retry_keywords, retry_errors, batch_limit
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';

import {
  OFFLINE_NETWORK_GUARD_PREFIX,
  isLoopbackHost
} from './helpers/offline-network-guard.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  okJson,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';
import { invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import { invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { globalPidgetsCircuitBreaker } from '../src/core/pinterest/client.mjs';
import { needsSerialRecoveryProbe } from '../src/core/pinterest/pin-pidgets-cooldown.mjs';
import { parsePidgetsPinRecord } from '../src/core/pinterest/pin-pidgets-parser.mjs';
import { pretriageCandidatesWithPidgets } from '../src/modules/newborn/surface-pidgets-pretriage.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const BreakerCtor = globalPidgetsCircuitBreaker.constructor;
const AUTH_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const GH_ENV = { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' };

function makeJsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('280.1 Offline Network Guard', () => {
  it('allows loopback hosts and blocks non-loopback fetch, http, and https calls', async () => {
    for (const allowed of ['localhost', 'sub.localhost', '127.0.0.1', '127.0.0.1:3000', '::1', '[::1]', '[::1]:8080', '0.0.0.0']) {
      assert.equal(isLoopbackHost(allowed), true, `Expected loopback allowed: ${allowed}`);
    }
    for (const blocked of ['example.test', 'widgets.pinterest.com', 'api.github.com:443', 'localhost.evil.test', '']) {
      assert.equal(isLoopbackHost(blocked), false, `Expected non-loopback blocked: ${blocked}`);
    }

    assert.throws(() => globalThis.fetch('https://example.test/ping'), (err) => err.message.includes(OFFLINE_NETWORK_GUARD_PREFIX));
    assert.throws(() => globalThis.fetch(new URL('http://widgets.pinterest.com/v3/pidgets/')), (err) => err.message.includes(OFFLINE_NETWORK_GUARD_PREFIX));
    assert.throws(() => http.request('http://example.test/a'), (err) => err.message.includes(OFFLINE_NETWORK_GUARD_PREFIX));
    assert.throws(() => http.request({ hostname: 'example.test', path: '/a' }), (err) => err.message.includes(OFFLINE_NETWORK_GUARD_PREFIX));
    assert.throws(() => http.request('http://127.0.0.1:8080/', { host: 'example.test:80' }), (err) => err.message.includes(OFFLINE_NETWORK_GUARD_PREFIX));
    assert.throws(() => http.get('http://example.test/b'), (err) => err.message.includes(OFFLINE_NETWORK_GUARD_PREFIX));
    assert.throws(() => https.request('https://api.github.com/repos/o/r'), (err) => err.message.includes(OFFLINE_NETWORK_GUARD_PREFIX));
    assert.throws(() => https.get({ host: 'api.github.com:443', path: '/' }), (err) => err.message.includes(OFFLINE_NETWORK_GUARD_PREFIX));

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('loopback-ok');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const fetchRes = await globalThis.fetch(`http://127.0.0.1:${port}/ok`);
      assert.equal(await fetchRes.text(), 'loopback-ok');

      const httpBody = await new Promise((resolve, reject) => {
        const req = http.get(`http://localhost:${port}/ok`, (res) => {
          let buf = '';
          res.on('data', (c) => { buf += c; });
          res.on('end', () => resolve(buf));
        });
        req.on('error', reject);
      });
      assert.equal(httpBody, 'loopback-ok');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('280.2 GET /api/newborn/idea-intelligence 30s Cache & Coalescing', () => {
  it('caches and coalesces concurrent identical requests via getCachedOrFetch(30_000) and isolates by workspace', async () => {
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();

    let upstreamCalls = 0;
    const sql = createMockSql((q) => {
      if (/FROM workspaces\b/i.test(q)) {
        return [
          { id: 1, name: 'WS1', slug: 'ws1', is_default: true },
          { id: 2, name: 'WS2', slug: 'ws2', is_default: false }
        ];
      }
      return [];
    });
    const app = makeTestApp({
      sql,
      env: {
        NEWBORN_FETCH_IMPL: async (url) => {
          upstreamCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          const u = String(url);
          if (u.includes('prefix_match')) return okJson([{ term: 'velvet chair', counts: [10, 15] }]);
          return okJson({
            resource_response: {
              data: {
                id: '551122', key: 'velvet chair', name: 'Velvet Chair', url_name: 'velvet-chair',
                internal_search_count: 18400, feed_update_time: '2026-12-01T00:00:00.000Z',
                seo_breadcrumbs: [{ name: 'Furniture' }], seo_related_interests: [], ideas_klp_pivots: []
              }
            }
          });
        }
      }
    });

    try {
      // Two concurrent calls (q vs term alias, mixed case) coalesce into 1 upstream fetch pair (2 requests)
      const [r1, r2] = await Promise.all([
        app.inject({ method: 'GET', url: '/api/newborn/idea-intelligence?q=Velvet+Chair&country=US', headers: AUTH_HDR }),
        app.inject({ method: 'GET', url: '/api/newborn/idea-intelligence?term=velvet+chair&country=US', headers: AUTH_HDR })
      ]);
      assert.deepEqual([r1.statusCode, r2.statusCode], [200, 200]);
      assert.equal(r1.json().internal_search_count, 18400);
      assert.equal(r2.json().internal_search_count, 18400);
      assert.equal(upstreamCalls, 2, 'Concurrent identical idea-intelligence lookups must coalesce');

      // Sequential cache hit within 30s makes zero additional upstream calls
      const r3 = await app.inject({ method: 'GET', url: '/api/newborn/idea-intelligence?keyword=velvet+chair&country=US', headers: AUTH_HDR });
      assert.equal(r3.statusCode, 200);
      assert.equal(upstreamCalls, 2, 'Subsequent hit within 30s must serve from cache');

      // Different workspace misses WS1 cache and issues its own upstream pair
      const rWs2 = await app.inject({
        method: 'GET', url: '/api/newborn/idea-intelligence?q=velvet+chair&country=US',
        headers: { ...AUTH_HDR, 'x-workspace-id': '2' }
      });
      assert.equal(rWs2.statusCode, 200);
      assert.equal(upstreamCalls, 4, 'WS2 must not share WS1 idea-intelligence cache key');
    } finally {
      invalidateWorkspaceCaches(null);
      await app.close();
    }
  });
});

describe('280.3 & 280.4 Pidgets Parser + Newborn Pretriage SSOT & Concurrency', () => {
  it('parses repin_count ?? repins, alt_text, is_video, and origin_pin_id in parsePidgetsPinRecord', () => {
    const rec = parsePidgetsPinRecord({
      id: '990000000001',
      origin_pin: { id: '990000000000' },
      repins: '2.5K',
      auto_alt_text: 'Minimal &amp; Cozy Lamp',
      videos: { video_list: {} },
      aggregated_pin_data: { aggregated_stats: { saves: '12K' } }
    });
    assert.deepEqual(
      [rec.pin_id, rec.origin_pin_id, rec.repin_count, rec.has_explicit_repins, rec.save_count, rec.alt_text, rec.is_video],
      ['990000000001', '990000000000', 2500, true, 12000, 'Minimal & Cozy Lamp', true]
    );

    const recExplicitZero = parsePidgetsPinRecord({ id: '990000000002', repin_count: 0, repins: 999, alt_text: 'Raw Alt' });
    assert.deepEqual([recExplicitZero.repin_count, recExplicitZero.origin_pin_id, recExplicitZero.alt_text, recExplicitZero.is_video], [0, null, 'Raw Alt', false]);
  });

  it('emits full flat pretriage DTO via parsePidgetsPinRecord + deriveIsLinkless, caps concurrency <= 2, and shares needsSerialRecoveryProbe', async () => {
    const cbClosed = new BreakerCtor({ host: 'pidgets', baseCooldownMs: 1000, jitterRatio: 0 });
    const cbHalf = new BreakerCtor({ host: 'pidgets', baseCooldownMs: 1000, jitterRatio: 0 });
    cbHalf.trip('HTTP 429', Date.now() - 5000, '1');
    const cbOpen = new BreakerCtor({ host: 'pidgets', baseCooldownMs: 60_000, jitterRatio: 0 });
    cbOpen.trip('HTTP 429', Date.now(), '60');
    assert.deepEqual([needsSerialRecoveryProbe(cbClosed), needsSerialRecoveryProbe(cbHalf), needsSerialRecoveryProbe(cbOpen)], [false, true, false]);

    let [inFlight, peak] = [0, 0];
    const ids = Array.from({ length: 200 }, (_, i) => String(991000000000 + i));
    const out = await pretriageCandidatesWithPidgets(ids, {
      pidgetsBreaker: cbClosed,
      requestJson: async (url) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 10));
        inFlight -= 1;
        const reqIds = (new URL(url).searchParams.get('pin_ids') || '').split(',');
        if (reqIds.includes('991000000000')) {
          return {
            ok: true, status: 200,
            data: {
              data: [
                {
                  id: '991000000000',
                  origin_pin: { id: '990999999999' },
                  title: 'Oak Desk &amp; Shelf',
                  description: 'Warm study setup',
                  auto_alt_text: 'Wood desk photo',
                  is_video: true,
                  repins: 400,
                  aggregated_pin_data: { aggregated_stats: { saves: 1000 } },
                  link: 'https://maker.example/desk',
                  pinner: { username: 'curator', full_name: 'Curator', profile_url: '/curator/', follower_count: 200, pin_count: 80 },
                  native_creator: { username: 'originmaker', full_name: 'Origin Maker', profile_url: '/originmaker/' },
                  board: { id: 'b1', name: 'Office Ideas', url: '/curator/office-ideas/' }
                },
                {
                  id: '991000000001',
                  title: 'Internal Linkless Pin',
                  domain: 'pinterest.co.uk',
                  link: 'https://pin.it/abc123',
                  pinner: { username: 'solo', follower_count: 100, pin_count: 20 }
                }
              ]
            }
          };
        }
        return { ok: true, status: 200, data: { data: [] } };
      }
    }, { concurrency: 8 });

    assert.ok(peak <= 2, `Pretriage must cap concurrency <= 2 even when caller requests 8 (got ${peak})`);

    const dto = out.get('991000000000');
    assert.deepEqual([
      dto.outlier_ratio, dto.effective_creator_username, dto.effective_creator_followers,
      dto.origin_pin_id, dto.is_repin, dto.alt_text, dto.is_video, dto.has_pidgets_repins,
      dto.pinner_username, dto.pinner_followers, dto.pinner_pin_count,
      dto.pin_board_name, dto.pin_board_url, dto.board_pin_count, dto.board_follower_count,
      dto.clean_domain, dto.is_linkless, dto.is_hydrated
    ], [
      5, 'originmaker', null,
      '990999999999', true, 'Wood desk photo', true, true,
      'curator', 200, 80,
      'Office Ideas', 'https://www.pinterest.com/curator/office-ideas/', null, null,
      'maker.example', false, false
    ]);

    const linklessDto = out.get('991000000001');
    assert.deepEqual([linklessDto.clean_domain, linklessDto.is_linkless, linklessDto.is_hydrated], [null, true, false]);
  });
});

describe('280.5 POST /api/newborn/cluster/enrich Fleet 202 vs Direct Contract Alignment', () => {
  it('surfaces retry_keywords, retry_errors, and batch_limit transparently on Fleet 202 and applies them in Direct 200', async () => {
    const mkSql = () => createMockSql((q) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }];
      if (/FROM newborn_keyword_clusters\b/i.test(q) && !/^\s*UPDATE\b/i.test(q)) {
        return [{ id: 77, workspace_id: 1, folder_id: null, seed_keyword: 'linen lamp', country: 'US', l1_interest: 'all', idea_page: {}, discovered_accounts: [], keyword_count: 120, enriched_count: 100, remaining_unenriched_count: 20, failed_volume_count: 4, metadata: {} }];
      }
      if (/FROM newborn_cluster_keywords\b/i.test(q)) {
        if (/COUNT\(\*\)/i.test(q) && !/OVER\s*\(/i.test(q)) {
          return [{ total: 120, enriched_count: 100, failed_count: 4, remaining: 20 }];
        }
        return ['linen lamp', 'linen sconce', 'linen pendant'].map((kw) => ({
          keyword: kw, normalized_keyword: kw, slug: kw.replace(/\s+/g, '-'),
          sources: ['trends'], sort_score: 50, metadata: { volume_enriched: false }, volume_error: true
        }));
      }
      return [];
    });

    const app = makeTestApp({ sql: mkSql(), env: GH_ENV });
    try {
      await withMockedGlobalFetch(async (url) => {
        const u = String(url);
        if (u.includes('/actions/workflows/')) return new Response(null, { status: 204 });
        return okJson({ resource_response: { data: { id: '7711', internal_search_count: 9000 } } });
      }, async () => {
        const fleetRes = await app.inject({
          method: 'POST', url: '/api/newborn/cluster/enrich', headers: AUTH_HDR,
          payload: JSON.stringify({ cluster_id: 77, execution_mode: 'fleet', retry_keywords: ['Linen Lamp', 'linen sconce'], retry_errors: true, batch_limit: 2 })
        });
        assert.equal(fleetRes.statusCode, 202);
        const fb = fleetRes.json();
        assert.deepEqual(
          [fb.queued, fb.execution_mode, fb.fleet_scope, fb.retry_errors, fb.retry_keywords, fb.retry_keywords_count, fb.batch_limit, fb.requested_targeted_count, fb.targeted_count, fb.force_refresh],
          [true, 'fleet', 'full_cluster', true, ['linen lamp', 'linen sconce'], 2, 2, 2, 120, true]
        );
        assert.deepEqual(fb.ignored_fleet_filters, ['retry_keywords', 'retry_errors', 'batch_limit']);

        const directRes = await app.inject({
          method: 'POST', url: '/api/newborn/cluster/enrich', headers: AUTH_HDR,
          payload: JSON.stringify({ cluster_id: 77, execution_mode: 'direct', retry_keywords: ['linen lamp', 'linen sconce'], retry_errors: true, batch_limit: 2 })
        });
        assert.equal(directRes.statusCode, 200);
        const db = directRes.json();
        assert.deepEqual([db.execution_mode, db.batch_limit, db.retry_errors, db.retry_keywords_count], ['direct', 2, true, 2]);
      });
    } finally {
      await app.close();
    }

    // Alpine client sends bounded batch_limit <= 10 in direct mode and surfaces bypassed Fleet filters
    const sent = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('newborn').code,
      factoryExpr: "newbornStudioApp('', 'cluster')",
      pathname: '/discover',
      fetchImpl: async (url, opts = {}) => {
        if (String(url).includes('/api/newborn/cluster/enrich')) {
          const body = JSON.parse(opts.body);
          sent.push(body);
          return makeJsonRes({
            success: true, queued: true, execution_mode: 'fleet', fleet_scope: 'full_cluster',
            targeted_count: 120, ignored_fleet_filters: ['retry_keywords', 'batch_limit']
          }, 202);
        }
        return makeJsonRes({ success: true });
      }
    });
    const vm = rig.appInstance;
    vm._setActiveCluster({ id: 77, keyword_count: 120, remaining_unenriched_count: 5, failed_volume_count: 3, keywords: [] });
    await vm.enrichClusterVolumesNow('direct');
    await vm.retryFailedClusterVolumes('direct');
    await vm.retryClusterVolume('linen lamp');
    assert.deepEqual(sent.map((b) => [b.execution_mode, b.batch_limit, Boolean(b.retry_errors), b.retry_keywords || null]), [
      ['direct', 5, false, null],
      ['direct', 3, true, null],
      ['direct', 1, false, ['linen lamp']]
    ]);
    assert.ok(vm.clusterEnrichQueuedMessage.includes('bypassed: retry_keywords, batch_limit'));
  });
});
