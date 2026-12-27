/**
 * tests/151-pr32-redteam-guards-dag-and-ui-regressions.test.mjs
 *
 * PR #32 Red-Team Audit P2 Polish Regressions (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 *  - P2-RT1: `urls-global-saves-guards.mjs` rethrows fatal PG SQLSTATEs (`42P01`, `42703`, `22P02`)
 *            in both `discoverArticleUrlVariants` and `queryDbCachedUrlGlobalSaves` while keeping
 *            safe fallback on transient connection errors (`ECONNRESET`, `57P01`).
 *  - P2-RT4: `sanitizeForJsonb` bounds exponential shared-reference DAG expansion via `MAX_JSONB_NODES`
 *            (< 500ms & bounded `JSON.stringify` on 25-30 level binary DAGs) while preserving normal
 *            shared references (`{ a: shared, b: shared }`) and realistic 500-pin batches intact.
 *  - P2-RT5: Domains CSV export truncation toast aligns to the 2,000-row backend cap (`first 2,000 rows`,
 *            no notice at 1,999 rows) and Watchlist bulk sync toast surfaces `deferred (cap 10)`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
  reconcileArticleUrlGlobalSaves,
  queryDbCachedUrlGlobalSaves
} from '../src/modules/pins/url-global-saves-service.mjs';
import { _resetBatchGlobalSavesRateLimitForTest } from '../src/routes/urls-global-saves-policy.mjs';
import { sanitizeForJsonb } from '../src/utils.mjs';
import { jsonbParam } from '../src/db/client.mjs';
import { resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import {
  TWO_WORKSPACES_FIXTURE,
  createMockSql,
  makeTestApp,
  makeWsHeaders,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const CMD_CODE = getClientJsAsset('command-palette').code;
const DOMAINS_CODE = getClientJsAsset('domains').code;
const WATCHLIST_CODE = getClientJsAsset('watchlist').code;

function makePgErr(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function makeJsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

describe('151.1 [P2-RT1] URL Global Saves Guards Fatal PG SQLSTATE Rethrow vs Transient Fallback', () => {
  it('rethrows fatal PG SQLSTATEs (42P01, 42703, 22P02) from discoverArticleUrlVariants & queryDbCachedUrlGlobalSaves', async () => {
    resetAllPinterestCircuitBreakers();
    _resetBatchGlobalSavesRateLimitForTest();

    const fatalCases = [
      ['42P01', 'relation "universal_master_pins" does not exist'],
      ['42703', 'column ump.destination_url does not exist'],
      ['22P02', 'invalid input syntax for type integer: "bad"']
    ];

    for (const [code, msg] of fatalCases) {
      let outboundFetches = 0;
      const failingSql = createMockSql(() => {
        throw makePgErr(code, msg);
      });

      await withMockedGlobalFetch(async () => {
        outboundFetches += 1;
        return new Response('receiveCount({"url":"https://blog.example.com/post","count":10})', { status: 200 });
      }, async () => {
        await assert.rejects(
          () => reconcileArticleUrlGlobalSaves(failingSql, 'https://blog.example.com/post', { workspaceId: 1, bypassCache: true }),
          (err) => err?.code === code,
          `discoverArticleUrlVariants must rethrow fatal SQLSTATE ${code}`
        );
        assert.equal(outboundFetches, 0, `Fatal SQLSTATE ${code} must abort before outbound Pinterest fetch`);

        const canonicalUrl = 'https://blog.example.com/post';
        const aliasMap = new Map([[canonicalUrl, new Set([canonicalUrl])]]);
        await assert.rejects(
          () => queryDbCachedUrlGlobalSaves(failingSql, [canonicalUrl], aliasMap, { workspaceId: 1 }),
          (err) => err?.code === code,
          `queryDbCachedUrlGlobalSaves must rethrow fatal SQLSTATE ${code}`
        );
      });
    }

    // Route-level parity: GET /api/urls/global-saves and POST /api/urls/batch-global-saves surface 500 on fatal PG SQLSTATE
    let routeFetches = 0;
    const routeSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (/WITH pfx AS/i.test(q)) throw makePgErr('42P01', 'relation "universal_master_pins" does not exist');
      if (/MAX\(ump\.url_global_saves\)/i.test(q)) throw makePgErr('42703', 'column ump.url_global_saves does not exist');
      return [];
    });
    const app = makeTestApp({ sql: routeSql });
    try {
      await withMockedGlobalFetch(async () => {
        routeFetches += 1;
        return new Response('receiveCount({"url":"https://blog.example.com/post","count":10})', { status: 200 });
      }, async () => {
        const getRes = await app.inject({
          method: 'GET',
          url: '/api/urls/global-saves?url=' + encodeURIComponent('https://blog.example.com/route-fatal'),
          headers: makeWsHeaders(1)
        });
        assert.equal(getRes.statusCode, 500, 'Fatal 42P01 in variant discovery must return HTTP 500, not silent 200');

        const batchRes = await app.inject({
          method: 'POST',
          url: '/api/urls/batch-global-saves',
          headers: makeWsHeaders(1),
          payload: { urls: ['https://blog.example.com/route-fatal-batch'] }
        });
        assert.equal(batchRes.statusCode, 500, 'Fatal 42703 in DB pre-read must return HTTP 500, not silent fallback');
        assert.equal(routeFetches, 0, 'Fatal PG errors must never fall through to live Pinterest fetch');
      });
    } finally {
      _resetBatchGlobalSavesRateLimitForTest();
      await app.close();
    }
  });

  it('preserves safe fallback on transient PG connection errors (ECONNRESET, 57P01) in both guards', async () => {
    resetAllPinterestCircuitBreakers();

    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    try {
      for (const [code, msg] of [
        ['ECONNRESET', 'read ECONNRESET'],
        ['57P01', 'terminating connection due to administrator command']
      ]) {
        const transientSql = createMockSql(() => {
          throw makePgErr(code, msg);
        });
        const url = `https://blog.example.com/transient-${code.toLowerCase()}`;
        let fetches = 0;

        await withMockedGlobalFetch(async () => {
          fetches += 1;
          return new Response(`receiveCount(${JSON.stringify({ url, count: 88 })})`, { status: 200 });
        }, async () => {
          const reconciled = await reconcileArticleUrlGlobalSaves(transientSql, url, { workspaceId: 1, bypassCache: true });
          assert.equal(reconciled.ok, true, `Transient ${code} must fall back to exact URL fetch`);
          assert.equal(reconciled.count, 88);
          assert.deepEqual(reconciled.queried_urls, [url]);
          assert.equal(fetches, 1);

          const aliasMap = new Map([[url, new Set([url])]]);
          const cachedMap = await queryDbCachedUrlGlobalSaves(transientSql, [url], aliasMap, { workspaceId: 1 });
          assert.ok(cachedMap instanceof Map);
          assert.equal(cachedMap.size, 0, `Transient ${code} in DB pre-read must return empty fallback Map`);
        });
      }
    } finally {
      console.warn = origWarn;
    }

    assert.ok(warnings.some((w) => w.includes('Variant discovery failed')), 'Expected warning log on transient variant error');
    assert.ok(warnings.some((w) => w.includes('DB pre-read failed')), 'Expected warning log on transient DB pre-read error');
  });
});

describe('151.2 [P2-RT4] sanitizeForJsonb DAG Node Budget & Shared-Reference Preservation', () => {
  it('completes 25-level and 30-level binary shared-reference DAGs in < 500ms with bounded JSON.stringify output', () => {
    let dag25 = { leaf: 'ok\u0000\uD800val' };
    for (let i = 0; i < 25; i++) {
      dag25 = { left: dag25, right: dag25 };
    }

    const t0 = performance.now();
    const cleaned25 = sanitizeForJsonb(dag25);
    const json25 = JSON.stringify(cleaned25);
    const elapsed25 = performance.now() - t0;

    assert.ok(elapsed25 < 500, `25-level binary DAG sanitize + JSON.stringify took ${elapsed25.toFixed(1)}ms (expected < 500ms)`);
    assert.ok(json25.includes('[MaxNodes]'), 'Bounded binary DAG output must include [MaxNodes] truncation marker');
    assert.ok(Buffer.byteLength(json25, 'utf8') < 8 * 1024 * 1024, 'Serialized binary DAG must remain strictly bounded');
    assert.equal(json25.includes('\u0000'), false, 'Sanitized output must strip null bytes');

    let arrDag30 = ['item\u0000'];
    for (let i = 0; i < 30; i++) {
      arrDag30 = [arrDag30, arrDag30];
    }
    const t1 = performance.now();
    const cleaned30 = sanitizeForJsonb(arrDag30);
    const json30 = JSON.stringify(cleaned30);
    const elapsed30 = performance.now() - t1;

    assert.ok(elapsed30 < 500, `30-level array binary DAG sanitize + JSON.stringify took ${elapsed30.toFixed(1)}ms (expected < 500ms)`);
    assert.ok(json30.includes('[MaxNodes]'));
    assert.ok(Buffer.byteLength(json30, 'utf8') < 8 * 1024 * 1024);

    // Verify db/client.mjs jsonbParam path stays bounded on the same binary DAG
    const t2 = performance.now();
    const bound = jsonbParam(null, dag25);
    const elapsedParam = performance.now() - t2;
    assert.equal(typeof bound, 'string');
    assert.ok(elapsedParam < 500, `jsonbParam on 25-level DAG took ${elapsedParam.toFixed(1)}ms`);
    assert.ok(bound.includes('[MaxNodes]'));
  });

  it('preserves realistic shared references ({ a: shared, b: shared }) and 500-pin (~20k-node) batches without truncation', () => {
    const shared = {
      label: 'cozy\u0000\uD800shelf',
      count: 42n,
      tags: ['home', 'diy\u0000'],
      meta: new Map([['source', 'serp\u0000']])
    };
    const out = sanitizeForJsonb({ a: shared, b: shared, list: [shared, shared] });
    const expected = { label: 'cozyshelf', count: 42, tags: ['home', 'diy'], meta: { source: 'serp' } };
    assert.deepEqual(out.a, expected);
    assert.deepEqual(out.b, expected);
    assert.deepEqual(out.list, [expected, expected]);
    assert.notEqual(out.a, out.b, 'Sanitized copies must be distinct tree nodes');

    // True cycles still report [Circular], and linear nesting > 32 still reports [MaxDepth]
    const cyc = { id: 1 };
    cyc.self = cyc;
    assert.equal(sanitizeForJsonb(cyc).self, '[Circular]');
    let deep = { leaf: true };
    for (let i = 0; i < 40; i++) deep = { child: deep };
    assert.ok(JSON.stringify(sanitizeForJsonb(deep)).includes('[MaxDepth]'));

    // Realistic 500 pins x 40 fields (~20.5k visits << 100k budget) stays 100% intact
    const batch500 = Array.from({ length: 500 }, (_, i) => {
      const rec = {};
      for (let f = 0; f < 40; f++) {
        rec[`field_${f}`] = f === 0 ? `pin_${i}\u0000` : i + f;
      }
      return rec;
    });
    const cleanBatch = sanitizeForJsonb(batch500);
    assert.equal(cleanBatch.length, 500);
    assert.equal(cleanBatch[0].field_0, 'pin_0');
    assert.equal(cleanBatch[499].field_0, 'pin_499');
    assert.equal(cleanBatch[499].field_39, 538);
    assert.equal(JSON.stringify(cleanBatch).includes('[MaxNodes]'), false, 'Realistic 500-pin batch must not hit node budget');
  });
});

describe('151.3 [P2-RT5] Domains CSV 2,000-Row Cap Toast & Watchlist Bulk Sync Deferred Cap Toast', () => {
  it('shows "(first 2,000 rows)" truncation toast at 2,000 exported rows when total > 2,000 and omits it at 1,999 rows', async () => {
    const rows2000 = Array.from({ length: 2000 }, (_, i) => ({
      domain: `site-${i + 1}.example.com`,
      total_pins: 10,
      total_saves: 500,
      daily_saves_velocity: 2.5
    }));
    const rows1999 = rows2000.slice(0, 1999);

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: CMD_CODE,
      studioCode: DOMAINS_CODE,
      factoryExpr: 'domainsApp()',
      pathname: '/domains',
      fetchImpl: async (url) => {
        if (String(url).startsWith('/api/domains?') && String(url).includes('for_export=true')) {
          return makeJsonRes({ success: true, total: 2500, limit: 2000, domains: rows2000 });
        }
        return makeJsonRes({ success: true, domains: [], total: 0 });
      }
    });
    const app = rig.appInstance;
    app.$watch = () => {};
    app.$nextTick = (fn) => { if (typeof fn === 'function') fn(); };

    const toasts = [];
    app.showToast = (msg, kind) => toasts.push({ msg: String(msg), kind: String(kind) });
    app.paeExportCsv = (filename, rows) => ({ filename, count: rows.length });

    // 1. Direct _exportDomainRowsToCsv at exact 2,000 cap with server total 2,500 -> shows truncation notice
    app._exportDomainRowsToCsv(rows2000, 2500);
    assert.deepEqual(toasts.at(-1), { msg: 'Exported 2000 domains to CSV (first 2,000 rows)', kind: 'success' });

    // 2. Direct _exportDomainRowsToCsv at 1,999 rows -> omits truncation notice
    app._exportDomainRowsToCsv(rows1999, 2500);
    assert.deepEqual(toasts.at(-1), { msg: 'Exported 1999 domains to CSV', kind: 'success' });
    assert.equal(toasts.at(-1).msg.includes('2,000'), false);
    assert.equal(toasts.at(-1).msg.includes('10,000'), false);

    // 3. Exact 2,000 rows when server total is also 2,000 -> no truncation occurred
    app._exportDomainRowsToCsv(rows2000, 2000);
    assert.deepEqual(toasts.at(-1), { msg: 'Exported 2000 domains to CSV', kind: 'success' });

    // 4. Async downloadDomainsCsv() end-to-end with backend returning 2,000 rows out of total 2,500
    app.currentPage = 1;
    app.totalDomains = 2500;
    app.domains = rows2000.slice(0, 25);
    await app.downloadDomainsCsv();
    assert.deepEqual(toasts.at(-1), { msg: 'Exported 2000 domains to CSV (first 2,000 rows)', kind: 'success' });
  });

  it('appends "<N> deferred (cap 10)" to Watchlist bulk sync toast whenever deferred_count > 0', async () => {
    let nextBulkResponse = { success: true, synced_count: 10, dispatched_count: 2, deferred_count: 4 };
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: CMD_CODE,
      studioCode: WATCHLIST_CODE,
      factoryExpr: 'window.watchlistApp()',
      pathname: '/watchlist',
      fetchImpl: async (url, opts = {}) => {
        const method = String(opts.method || 'GET').toUpperCase();
        if (String(url) === '/api/watchlist' && method === 'POST') {
          return makeJsonRes(nextBulkResponse);
        }
        return makeJsonRes({ success: true, items: [], counts: { all: 0, creator: 0, domain: 0, pin: 0 }, watched_domains: [] });
      }
    });
    const vm = rig.appInstance;
    const toasts = [];
    vm.showToast = (msg, kind) => toasts.push({ msg: String(msg), kind: String(kind) });

    // 1. Mixed pulsed + dispatched + deferred
    vm.selectedCreatorIds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
    await vm.bulkSyncSelectedCreators();
    assert.deepEqual(toasts.at(-1), {
      msg: 'Bulk sync: 10 pulsed, 2 full sweeps dispatched, 4 deferred (cap 10)',
      kind: 'success'
    });

    // 2. Pulsed + deferred only
    nextBulkResponse = { success: true, synced_count: 10, dispatched_count: 0, deferred_count: 3 };
    vm.selectedCreatorIds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
    await vm.bulkSyncSelectedCreators();
    assert.deepEqual(toasts.at(-1), {
      msg: 'Bulk sync: 10 pulsed, 3 deferred (cap 10)',
      kind: 'success'
    });

    // 3. Deferred only
    nextBulkResponse = { success: true, synced_count: 0, dispatched_count: 0, deferred_count: 5 };
    vm.selectedCreatorIds = [1, 2, 3, 4, 5];
    await vm.bulkSyncSelectedCreators();
    assert.deepEqual(toasts.at(-1), {
      msg: 'Bulk sync: 5 deferred (cap 10)',
      kind: 'success'
    });

    // 4. Zero deferred omits deferred suffix
    nextBulkResponse = { success: true, synced_count: 6, dispatched_count: 0, deferred_count: 0 };
    vm.selectedCreatorIds = [1, 2, 3, 4, 5, 6];
    await vm.bulkSyncSelectedCreators();
    assert.deepEqual(toasts.at(-1), {
      msg: 'Bulk sync: 6 pulsed',
      kind: 'success'
    });
    assert.equal(toasts.at(-1).msg.includes('deferred'), false);
  });
});
