/**
 * tests/146-pr32-recursion-cache-telemetry-and-prune.test.mjs
 *
 * PR #32 Worker 2 Behavioral & Adversarial Hardening Suite (<= 490 NL, LF-only, 0 node:fs, 0 public IPv4):
 *  1. Unbounded recursion depth caps (5,000+ deep nesting & cycles — 0 RangeError) across all 8 helpers
 *  2. P1-02: POST /api/cache/invalidate 32-scope cap (400 TOO_MANY_SCOPES), Set dedup & single-pass cache eviction
 *  3. P2-12 & P3-07: Async collectDiskTelemetry singleflight/TTL caching + forceRefresh + eager vendor assets
 *  4. P2-13: POST /api/workspaces/retention/prune 409 PRUNE_IN_PROGRESS mutex, concurrency=1 & per-workspace 429 cooldown
 *  5. P3-07 & P3-08: sql-readonly.mjs linear 50k-$ scan + tightened SELECT...INTO, and safeWaitUntil QueueOverflow warning
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { sanitizeForJsonb } from '../src/utils.mjs';
import { normalizeMetadata } from '../src/modules/pins/dossier-normalizers.mjs';
import { captureGuidedSearchCapsules } from '../scripts/lib/cluster-intel-parser.mjs';
import { buildHuntOverridesFromBody } from '../src/routes/newborn-hunt-overrides.mjs';
import { deepClonePlain } from '../src/modules/newborn/fleet-work-unit-builders.mjs';
import { buildNewbornDedupeKey } from '../src/modules/newborn/run-queue-state.mjs';
import { extractCanonicalAnnotations } from '../src/domain/pin-intelligence-titles.mjs';
import { MAX_TAXONOMY_BREADCRUMB_DEPTH, packCompactBreadcrumbs, unpackCompactBreadcrumbs } from '../src/domain/taxonomy-diet.mjs';
import { classifyInterestHierarchy, buildUnifiedCategoryTrees } from '../src/domain/taxonomy-tree.mjs';
import { TtlSingleflightCache } from '../src/lib/ttl-cache.mjs';
import { collectDiskTelemetry } from '../src/lib/disk-telemetry.mjs';
import { getVendorAsset } from '../src/ui/shell-asset.mjs';
import { stripSqlCommentsAndLiterals, isReadOnlyQuery } from '../src/db/sql-readonly.mjs';
import { getCachedOrFetch, safeWaitUntil, registerDefaultBackgroundQueue } from '../src/http/security-and-response.mjs';
import { AsyncTaskQueue } from '../src/http/server-lifecycle.mjs';
import { TWO_WORKSPACES_FIXTURE, createMockSql, makeTestApp, makeWsHeaders } from './helpers/mock-harness.mjs';

function buildDeepObj(depth, key = 'child', leaf = { ok: true }) {
  let cur = leaf;
  for (let i = 0; i < depth; i++) cur = { [key]: cur };
  return cur;
}

function buildDeepArr(depth, leaf = { ok: true }) {
  let cur = leaf;
  for (let i = 0; i < depth; i++) cur = [cur];
  return cur;
}

function measureObjDepth(val, limit = 100) {
  let d = 0;
  let cur = val;
  while (cur && typeof cur === 'object' && d < limit) {
    if (Array.isArray(cur)) {
      if (cur.length === 0) break;
      cur = cur[0];
    } else {
      const keys = Object.keys(cur);
      if (keys.length === 0) break;
      cur = cur[keys[0]];
    }
    d += 1;
  }
  return d;
}

describe('146.1 Unbounded Recursion Depth Caps (5,000+ Deep Nesting & Cycles — Zero RangeError)', () => {
  it('caps sanitizeForJsonb (32), normalizeMetadata (16), and captureGuidedSearchCapsules (24) without stack overflow', () => {
    const cleanDeepObj = sanitizeForJsonb(buildDeepObj(5500, 'n', 'clean\u0000val'));
    assert.equal(typeof JSON.stringify(cleanDeepObj), 'string');
    assert.ok(measureObjDepth(cleanDeepObj) <= 32, 'sanitizeForJsonb must cap nested object depth at 32');

    const cleanDeepArr = sanitizeForJsonb(buildDeepArr(5500, 'leaf'));
    assert.ok(measureObjDepth(cleanDeepArr) <= 32, 'sanitizeForJsonb must cap nested array depth at 32');

    const normal = sanitizeForJsonb({
      text: 'hi\u0000\uD800there',
      big: 42n,
      dt: new Date('2026-12-01T00:00:00.000Z'),
      nested: { arr: [1, { k: 'v\u0000' }] }
    });
    assert.deepEqual(normal, { text: 'hithere', big: 42, dt: '2026-12-01T00:00:00.000Z', nested: { arr: [1, { k: 'v' }] } });

    assert.deepEqual(normalizeMetadata(buildDeepArr(5500, { title: 'Deep' })), {});
    const cycArr = [];
    cycArr.push(cycArr);
    assert.deepEqual(normalizeMetadata(cycArr), {});
    let nestedJsonStr = JSON.stringify({ a: 1 });
    for (let i = 0; i < 18; i++) nestedJsonStr = JSON.stringify(nestedJsonStr);
    assert.deepEqual(normalizeMetadata(nestedJsonStr), {});
    assert.deepEqual(normalizeMetadata([{ a: 1 }, '{"b":"ok","empty":""}']), { a: 1, b: 'ok' });

    let deepCapsule = { type: 'explorearticle', title: 'Hidden Too Deep' };
    for (let i = 0; i < 5500; i++) deepCapsule = { objects: [deepCapsule] };
    const rootCapsule = {
      objects: [{ type: 'explorearticle', title: 'Minimalist Ceramic Vase', node_id: 'RXhwbG9yZUFydGljbGUx' }, deepCapsule]
    };
    rootCapsule.objects.push(rootCapsule);
    const bubbles = new Set();
    const capsulesMap = new Map();
    const origLog = console.log;
    console.log = () => {};
    try {
      captureGuidedSearchCapsules(rootCapsule, {
        pinId: '900000000001', guidedSearchBubbles: bubbles, guidedSearchCapsulesMap: capsulesMap, env: {}
      });
    } finally {
      console.log = origLog;
    }
    assert.equal(bubbles.has('Minimalist Ceramic Vase'), true);
    assert.equal(bubbles.has('Hidden Too Deep'), false, 'Deeply nested capsule past depth 24 must be skipped');
  });

  it('caps deepMergePlain, deepClonePlain, canonicalizeJsonValue, extractCanonicalAnnotations, and taxonomy-tree without RangeError', () => {
    const deepOverrides = buildDeepObj(5500, 'lvl', { enabled: true });
    const mergedOv = buildHuntOverridesFromBody({ settings_overrides: deepOverrides });
    assert.ok(measureObjDepth(mergedOv) <= 16, 'deepMergePlain must cap depth <= 16');
    const cycOv = { discovery: {} };
    cycOv.discovery.self = cycOv;
    assert.equal(typeof JSON.stringify(buildHuntOverridesFromBody({ settings_overrides: cycOv })), 'string');

    assert.ok(measureObjDepth(deepClonePlain(buildDeepObj(5500, 'k', 7))) <= 16, 'deepClonePlain must cap object depth <= 16');
    assert.ok(measureObjDepth(deepClonePlain(buildDeepArr(5500, 'x'))) <= 16, 'deepClonePlain must cap array depth <= 16');
    const wideArr = Array.from({ length: 25 }, (_, i) => ({ idx: i }));
    assert.equal(deepClonePlain(wideArr)[24].idx, 24, 'Wide array items past index 16 must not be truncated');

    const deepKey = buildNewbornDedupeKey('discovery', { seedQueries: ['oak lamp'], settingsOverrides: deepOverrides });
    assert.ok(typeof deepKey === 'string' && deepKey.startsWith('discovery|ws:1|'));
    assert.equal(typeof buildNewbornDedupeKey('discovery', { seedQueries: ['oak lamp'], settingsOverrides: cycOv }), 'string');
    const kA = buildNewbornDedupeKey('discovery', { settingsOverrides: { z: 1, a: { c: 3, b: 2 } } });
    const kB = buildNewbornDedupeKey('discovery', { settingsOverrides: { a: { b: 2, c: 3 }, z: 1 } });
    assert.equal(kA, kB, 'Canonical key ordering at normal depth must remain deterministic');

    assert.deepEqual(extractCanonicalAnnotations(buildDeepObj(5500, 'visual_annotations', ['Oak Desk'])), []);
    const cycA = {};
    const cycB = { visual_annotations: cycA };
    cycA.visual_annotations = cycB;
    assert.deepEqual(extractCanonicalAnnotations(cycA), []);
    assert.deepEqual(extractCanonicalAnnotations({ metadata: { visual_annotations: ['Oak Desk', 'oak desks'] } }), ['oak desk']);

    const hugeCrumbs = Array.from({ length: 5000 }, (_, i) => ({ name: `Cat ${i}`, id: String(10000 + i) }));
    assert.equal(packCompactBreadcrumbs(hugeCrumbs, [], { maxDepth: MAX_TAXONOMY_BREADCRUMB_DEPTH }).length, 16);
    assert.equal(unpackCompactBreadcrumbs(hugeCrumbs, [], { decode: true, maxDepth: MAX_TAXONOMY_BREADCRUMB_DEPTH }).seo_breadcrumb_links.length, 16);
    assert.ok(packCompactBreadcrumbs(hugeCrumbs).length <= 512, 'Hostile 5,000-item breadcrumb array must be bounded');
    assert.ok(classifyInterestHierarchy({ slug: 'leaf', label: 'Leaf', mapped: true, links: hugeCrumbs }).category_tree_links.length <= 16);

    const deepBranchStr = Array.from({ length: 5000 }, (_, i) => `Lvl${i}`).join(' > ');
    const manyRootRows = Array.from({ length: 30 }, (_, r) => ({
      slug: `leaf-r${r}`, label: `Leaf R${r}`, taxonomy_status: 'mapped',
      category_tree: `Root${r} > Mid${r} > Leaf R${r}`, pin_count: 5, search_volume: 1000
    }));
    const treeOut = buildUnifiedCategoryTrees([
      { slug: 'deep-leaf', label: 'Deep Leaf', taxonomy_status: 'mapped', category_tree: deepBranchStr, pin_count: 5 },
      { slug: 'deep-links', label: 'Deep Links', taxonomy_status: 'mapped', display_links: hugeCrumbs, pin_count: 5 },
      ...manyRootRows
    ]);
    const deepRoot = treeOut.taxonomy_hierarchy.roots.find((r) => r.name === 'Lvl0');
    assert.ok(deepRoot, 'Deep branch root must still be emitted');
    let maxDepthSeen = 0;
    let cursor = deepRoot;
    while (cursor && Array.isArray(cursor.children) && cursor.children.length > 0 && maxDepthSeen < 50) {
      cursor = cursor.children[0];
      maxDepthSeen += 1;
    }
    assert.ok(maxDepthSeen < 16, `Tree depth must be capped <= 16 (got ${maxDepthSeen + 1} levels)`);
    assert.equal(treeOut.taxonomy_hierarchy.roots.find((r) => r.name === 'Root29')?.children?.[0]?.name, 'Mid29');
  });
});

describe('146.2 P1-02 POST /api/cache/invalidate Scope Cap, Set Dedup & Single-Pass Cache Eviction', () => {
  it('rejects >32 scopes with HTTP 400 TOO_MANY_SCOPES rapidly and performs single-pass multi-prefix eviction', async () => {
    const sql = createMockSql((q) => (/FROM workspaces/i.test(q) ? TWO_WORKSPACES_FIXTURE : []));
    const app = makeTestApp({ sql });
    try {
      await app.ready();
      const headers = makeWsHeaders(1);
      const t0 = performance.now();
      const tooManyArr = await app.inject({
        method: 'POST', url: '/api/cache/invalidate', headers,
        payload: JSON.stringify({ scopes: Array.from({ length: 120 }, (_, i) => `custom_scope_${i}`) })
      });
      const elapsedMs = performance.now() - t0;
      assert.deepEqual([tooManyArr.statusCode, tooManyArr.json().error], [400, 'TOO_MANY_SCOPES']);
      assert.ok(elapsedMs < 1500, `120-scope rejection must be fast (got ${elapsedMs.toFixed(1)}ms)`);

      for (const payload of [
        { scope: Array.from({ length: 100 }, (_, i) => `s${i}`).join(',') },
        { scope: ','.repeat(500) },
        { scope: Array.from({ length: 20 }, (_, i) => `a${i}`).join(','), scopes: Array.from({ length: 20 }, (_, i) => `b${i}`) }
      ]) {
        const res = await app.inject({ method: 'POST', url: '/api/cache/invalidate', headers, payload: JSON.stringify(payload) });
        assert.deepEqual([res.statusCode, res.json().error], [400, 'TOO_MANY_SCOPES']);
      }

      let ws1Fetches = 0;
      let ws2Fetches = 0;
      await getCachedOrFetch('ws:1:custom_alpha:list', async () => ({ v: ++ws1Fetches }), 60_000, 60_000);
      await getCachedOrFetch('ws:2:custom_alpha:list', async () => ({ v: ++ws2Fetches }), 60_000, 60_000);
      const okRes = await app.inject({
        method: 'POST', url: '/api/cache/invalidate', headers,
        payload: JSON.stringify({ scope: 'custom_alpha,custom_beta', scopes: ['custom_alpha', 'custom_gamma'] })
      });
      assert.equal(okRes.statusCode, 200, okRes.body);
      assert.deepEqual(okRes.json().scopes, ['custom_alpha', 'custom_beta', 'custom_gamma']);
      await getCachedOrFetch('ws:1:custom_alpha:list', async () => ({ v: ++ws1Fetches }), 60_000, 60_000);
      await getCachedOrFetch('ws:2:custom_alpha:list', async () => ({ v: ++ws2Fetches }), 60_000, 60_000);
      assert.deepEqual([ws1Fetches, ws2Fetches], [2, 1], 'WS1 custom prefix must evict while WS2 stays warm');
    } finally {
      await app.close();
    }

    const cache = new TtlSingleflightCache({ maxEntries: 64, defaultTtlMs: 60_000 });
    cache.set('ws:1:domains:a', 1);
    cache.set('ws:1:pins:b', 2);
    cache.set('ws:1:creators:c', 3);
    cache.set('ws:2:domains:a', 4);
    const epochBefore = cache.epoch;
    cache.invalidateWorkspace(1, ['domains', 'pins', 'domains']);
    assert.equal(cache.epoch, epochBefore + 1, 'Multi-prefix invalidation must bump epoch exactly once');
    assert.deepEqual(
      [cache.get('ws:1:domains:a'), cache.get('ws:1:pins:b'), cache.get('ws:1:creators:c'), cache.get('ws:2:domains:a')],
      [undefined, undefined, 3, 4]
    );
    assert.deepEqual([cache.isWriteValid('ws:1:domains:a', epochBefore), cache.isWriteValid('ws:1:creators:c', epochBefore)], [false, true]);
  });
});

describe('146.3 P2-12 Async collectDiskTelemetry Singleflight/TTL Cache & P3-07 Eager Vendor Assets', () => {
  it('coalesces concurrent async collectDiskTelemetry calls, serves cached TTL snapshot, honors forceRefresh & preloads vendor assets', async () => {
    let clockMs = 1_800_000_000_000;
    let statfsCalls = 0;
    let accessCalls = 0;
    let releaseStatfs;
    let statfsGate = new Promise((r) => { releaseStatfs = r; });

    const accessFn = async (p) => { accessCalls += 1; if (p !== '/data') throw new Error('ENOENT'); };
    const statfsFn = async (p) => {
      statfsCalls += 1;
      await statfsGate;
      return { bsize: 4096, blocks: 1000, bavail: p === '/data' ? 400 : 900 };
    };
    const sql = createMockSql((q) => {
      if (/pg_database_size/i.test(q)) return [{ database_size_bytes: 10_000_000 }];
      if (/pg_total_relation_size/i.test(q)) {
        return [{ table_name: 'pins_daily_metrics', total_bytes: 5_000_000, table_bytes: 3_000_000, index_bytes: 2_000_000, estimated_rows: 1000 }];
      }
      return [];
    });

    const opts = { sql, env: {}, platform: 'linux', accessFn, statfsFn, nowFn: () => clockMs, cacheTtlMs: 20_000 };
    const concurrent = Promise.all([
      collectDiskTelemetry(opts), collectDiskTelemetry(opts), collectDiskTelemetry(opts), collectDiskTelemetry(opts), collectDiskTelemetry(opts)
    ]);
    await new Promise((r) => setTimeout(r, 15));
    releaseStatfs();
    const results = await concurrent;

    assert.deepEqual([statfsCalls, accessCalls, sql.calls.length, results[0].mount_path, results[0].usage_pct], [1, 1, 2, '/data', 60]);

    results[0].top_tables.push({ table_name: 'poisoned' });
    clockMs += 5_000;
    const warm = await collectDiskTelemetry(opts);
    assert.deepEqual([statfsCalls, sql.calls.length, warm.top_tables.length], [1, 2, 1]);

    statfsGate = Promise.resolve();
    const forced = await collectDiskTelemetry({ ...opts, forceRefresh: true });
    assert.deepEqual([statfsCalls, sql.calls.length, forced.available], [2, 4, true]);

    clockMs += 25_000;
    await collectDiskTelemetry(opts);
    assert.deepEqual([statfsCalls, sql.calls.length], [3, 6]);

    for (const file of ['tailwind.css', 'pae-icons.svg', 'alpine.min.js']) {
      const asset = getVendorAsset(file);
      assert.ok(asset && Buffer.isBuffer(asset.buf) && asset.buf.length > 0 && asset.etag, `Vendor asset ${file} must be loaded`);
    }
  });
});

describe('146.4 P2-13 POST /api/workspaces/retention/prune Mutex (409), concurrency=1 & Per-Workspace Cooldown (429)', () => {
  it('returns 409 PRUNE_IN_PROGRESS during active prune, runs lanes with concurrency=1, and enforces per-workspace per-app 429 cooldown', async () => {
    let activeQueries = 0;
    let maxConcurrentQueries = 0;
    let holdFirstDelete = true;
    let releaseFirstDelete;
    const firstDeleteGate = new Promise((r) => { releaseFirstDelete = r; });

    const sql = createMockSql(async (q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, retention_enabled: true, retention_days: 95 }];
      if (/DELETE FROM|UPDATE workspace_newborn_pins|candidate_pdm/i.test(q)) {
        activeQueries += 1;
        maxConcurrentQueries = Math.max(maxConcurrentQueries, activeQueries);
        if (holdFirstDelete) { holdFirstDelete = false; await firstDeleteGate; }
        else await new Promise((r) => setTimeout(r, 2));
        activeQueries -= 1;
      }
      return [];
    });

    const appA = makeTestApp({ sql, env: { PAE_RETENTION_PRUNE_COOLDOWN_MS: '30000' } });
    const appB = makeTestApp({ sql, env: { PAE_RETENTION_PRUNE_COOLDOWN_MS: '30000' } });
    try {
      await Promise.all([appA.ready(), appB.ready()]);
      const firstReq = appA.inject({
        method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(1),
        payload: JSON.stringify({ dry_run: false, retention_days: 95 })
      });
      await new Promise((r) => setTimeout(r, 25));

      const concurrentRes = await appA.inject({
        method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(1),
        payload: JSON.stringify({ dry_run: true, retention_days: 95 })
      });
      assert.deepEqual([concurrentRes.statusCode, concurrentRes.json().error, concurrentRes.json().code], [409, 'PRUNE_IN_PROGRESS', 'PRUNE_IN_PROGRESS']);
      assert.ok(concurrentRes.headers['retry-after']);

      releaseFirstDelete();
      const firstRes = await firstReq;
      assert.equal(firstRes.statusCode, 200, firstRes.body);
      assert.equal(maxConcurrentQueries, 1, 'HTTP-triggered prune MUST execute with concurrency=1');

      const cooledRes = await appA.inject({
        method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(1),
        payload: JSON.stringify({ dry_run: false, retention_days: 95 })
      });
      assert.deepEqual([cooledRes.statusCode, cooledRes.json().error, cooledRes.json().code], [429, 'PRUNE_COOLDOWN_ACTIVE', 'PRUNE_COOLDOWN_ACTIVE']);
      assert.ok(Number(cooledRes.headers['retry-after']) >= 1);

      const ws2Res = await appA.inject({
        method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(2),
        payload: JSON.stringify({ dry_run: false, retention_days: 95 })
      });
      assert.equal(ws2Res.statusCode, 200, ws2Res.body);

      const bDry1 = await appB.inject({ method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(1), payload: JSON.stringify({ dry_run: true, retention_days: 95 }) });
      const bLive1 = await appB.inject({ method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(1), payload: JSON.stringify({ dry_run: false, retention_days: 95 }) });
      const bDry2 = await appB.inject({ method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(1), payload: JSON.stringify({ dry_run: true, retention_days: 95 }) });
      assert.deepEqual([bDry1.statusCode, bLive1.statusCode, bDry2.statusCode], [200, 200, 429]);
    } finally {
      await appA.close();
      await appB.close();
    }
  });
});

describe('146.5 P3-07/P3-08 sql-readonly.mjs Linear 50k-$ Scan, SELECT...INTO & safeWaitUntil Overflow Warning', () => {
  it('scans 50,000 $ tokens linearly without slice thrash, tightens SELECT...INTO, and logs redacted QueueOverflow warnings', async () => {
    const fiftyKParams = `SELECT ${Array.from({ length: 50_000 }, (_, i) => `$${i + 1}`).join(', ')} FROM pins`;
    const t0 = performance.now();
    const stripped = stripSqlCommentsAndLiterals(fiftyKParams);
    const ro = isReadOnlyQuery(fiftyKParams);
    const elapsedMs = performance.now() - t0;
    assert.equal(ro, true);
    assert.ok(stripped.length > 50_000);
    assert.ok(elapsedMs < 1500, `50k $ tokens must scan linearly without O(N^2) slicing (got ${elapsedMs.toFixed(1)}ms)`);

    for (const badSql of [
      'SELECT * INTO new_tbl FROM pins',
      'SELECT * INTO TEMP tmp_tbl FROM pins',
      'SELECT * INTO UNLOGGED tmp_tbl FROM pins',
      'WITH c AS (SELECT 1 INTO tmp_tbl) SELECT * FROM c',
      'SELECT 1 AS into, 2 INTO bad_tbl FROM pins'
    ]) {
      assert.equal(isReadOnlyQuery(badSql), false, `Must reject: ${badSql}`);
    }
    for (const okSql of ['SELECT 1 AS into FROM pins', 'SELECT 1 AS   into FROM pins', 'SELECT t.into, t.into_col FROM pins t']) {
      assert.equal(isReadOnlyQuery(okSql), true, `Must allow: ${okSql}`);
    }

    const manySelects = Array.from({ length: 400 }, () => 'SELECT 1').join(' UNION ');
    const tSel = performance.now();
    assert.equal(isReadOnlyQuery(manySelects), true);
    assert.ok((performance.now() - tSel) < 500, '400 chained SELECTs without INTO must not trigger regex backtracking');

    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    const tinyQueue = new AsyncTaskQueue(1, 1);
    let releaseBlocker;
    const blocker = new Promise((r) => { releaseBlocker = r; });
    try {
      registerDefaultBackgroundQueue(tinyQueue);
      safeWaitUntil(null, () => blocker, 'task_1');
      safeWaitUntil(null, async () => {}, 'task_2');
      safeWaitUntil(null, async () => {}, 'task_3_overflow');
      await new Promise((r) => setTimeout(r, 15));

      registerDefaultBackgroundQueue({
        add() {
          const err = new Error('Overflow with API_SECRET_KEY=top_secret_token_999');
          err.name = 'QueueOverflowError';
          return Promise.reject(err);
        }
      });
      safeWaitUntil(null, async () => {}, 'task_4_custom_overflow');
      await new Promise((r) => setTimeout(r, 15));
    } finally {
      releaseBlocker();
      registerDefaultBackgroundQueue(new AsyncTaskQueue(4, 250));
      console.warn = origWarn;
    }

    assert.ok(
      warnings.some((w) => w.includes('task_3_overflow') && (w.includes('QUEUE_SATURATED') || w.includes('Background task queue saturated'))),
      `Expected saturated warning, got: ${warnings.join(' | ')}`
    );
    const customWarn = warnings.find((w) => w.includes('task_4_custom_overflow'));
    assert.ok(customWarn, `Expected custom QueueOverflowError warning, got: ${warnings.join(' | ')}`);
    assert.equal(customWarn.includes('top_secret_token_999'), false, 'Overflow warning must redact secrets');
  });
});
