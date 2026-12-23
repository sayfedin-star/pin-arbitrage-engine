/**
 * tests/133-batch1-wire-cache-idempotency-contracts.test.mjs
 *
 * Batch 1 Wire Budget, Decoupled Slim Keywords, Idempotency-Key, Dedup Window & Cache Isolation Suite:
 * 1. `page_50` on synthetic 450-kw campaign strictly `< 65 KiB` UTF-8 with 50/50 pins, up to 9 annotations,
 *    `top_creators` intact, and retired `seasonality` & `keyword_counts` absent
 * 2. Paginated & searchable `GET /api/folders/:id/keywords?fields=slim` (`> 500` keywords under `< 65 KiB`)
 * 3. `Idempotency-Key` replay / `409` conflict / in-progress guard + `dedupActiveFolderWindowHours`
 *    across `POST /api/keywords/intake`, `POST /api/newborn/discover`, and `POST /api/newborn/cluster/hunt`
 * 4. Indexed/hash-joined `linkKeywordExpansionsOnIntakeTx` SQL shape & rollback snapshot
 * 5. `estimateApproxBytes()` accuracy on realistic 5,000-pin objects + `crossoverViewCache` in
 *    `FOLDER_EXACT_CACHES` single-folder & cross-workspace isolation
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import { sliceFolderCrossoverResponse } from '../src/modules/keywords/folders-crossover-query.mjs';
import { calculateFolderCrossover } from '../src/modules/keywords/folders-crossover.mjs';
import { linkKeywordExpansionsOnIntakeTx } from '../src/modules/keywords/intake-folder-tx.mjs';
import { createIdempotencyStore, _resetIdempotencyStoresForTest } from '../src/http/idempotency.mjs';
import { estimateApproxBytes } from '../src/lib/ttl-cache-helpers.mjs';
import {
  invalidateFolderCache,
  invalidateWorkspaceCaches,
  getWorkspaceCacheRegistryStats
} from '../src/lib/cache-registry.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const GH_ENV = { GITHUB_PAT: 'ghp_batch1_wire_token_9999', GITHUB_REPOSITORY: 'owner/pae', GITHUB_REF: 'main' };
const AUTH = (wid = 1, extra = {}) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json', ...extra });

describe('133. Batch 1 — < 65 KiB 450-kw Crossover, Slim Keywords, Idempotency-Key & Cache Isolation', () => {
  it('1. page_50 on synthetic 450-kw campaign stays < 65 KiB UTF-8 with 50/50 pins, up to 9 annotations, top_creators intact & retired keys absent', async () => {
    const folderKeywords = Array.from({ length: 450 }, (_, i) => ({
      id: 1001 + i,
      keyword: `minimalist autumn decor idea ${String(i + 1).padStart(3, '0')}`
    }));
    const pinRows = Array.from({ length: 60 }, (_, idx) => ({
      pin_id: String(910000000001 + idx),
      keyword_id: folderKeywords[idx % 450].id,
      keyword: folderKeywords[idx % 450].keyword,
      rank_position: (idx % 25) + 1,
      guest_rank_position: (idx % 25) + 1,
      is_displaced: false,
      title: `Handcrafted Minimalist Ceramic Vase Styling Idea #${idx + 1}`,
      domain: `homestyle${idx % 12}.example.com`,
      clean_domain: `homestyle${idx % 12}.example.com`,
      destination_url: `https://homestyle${idx % 12}.example.com/posts/ceramic-vase-${idx + 1}`,
      image_url: `https://i.pinimg.com/736x/aa/bb/cc/${String(idx).padStart(32, 'a')}.jpg`,
      creator_username: `studio_creator_${idx % 8}`,
      save_count: 5000 - idx * 30,
      repin_count: 420 - idx * 2,
      daily_save_velocity: 45.5 - (idx * 0.4),
      delta_saves_24h: 45,
      delta_repins_24h: 6,
      gains_3d: 130,
      is_hydrated: true,
      visual_annotations: Array.from({ length: 9 }, (__, t) => `Tag ${idx % 10} Style ${t + 1}`),
      metadata: {}
    }));
    const sql = createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) {
        return Array.from({ length: 8 }, (_, i) => ({
          id: 500 + i, username: `studio_creator_${i}`, display_name: `Studio Creator ${i}`,
          monthly_reach: 250_000 + i * 10_000, profile_views: 400_000, profile_status: 'active',
          has_creator_studio: true, reach_delta_24h: 1200, reach_delta_3d: 3500
        }));
      }
      return [];
    });

    const mat = await buildFolderCrossoverMatrix({
      sql,
      folder: { id: 10, workspace_id: 1, name: '450-KW Mega Campaign', pin_graph_seeds_count: 4 },
      folderKeywords,
      totalKeywords: 450,
      pinRows: pinRows.slice(0, 50),
      workspaceId: 1,
      sqlFilteredTotal: 60,
      sqlSummary: {
        total_unique_pins: 60, unique_creative_pins_count: 60, active_pins_count: 60,
        vault_pins_count: 0, tracked_only_pins_count: 0, super_pins_count: 0,
        monopoly_domain_count: 12, monopoly_creator_count: 8,
        saves_24h_total: 1800, saves_24h_cov: 60, repins_24h_total: 360, repins_24h_cov: 60,
        saves_3d_total: 7800, saves_3d_cov: 60, repins_3d_total: 1200, repins_3d_cov: 60,
        total_saves_all: 246000, total_repins_all: 21600,
        top_creators_json: Array.from({ length: 8 }, (_, i) => ({ username: `studio_creator_${i}`, pin_count: 7, total_saves: 28000, keywords_count: 5 }))
      }
    });
    const page50 = sliceFolderCrossoverResponse(mat, { limit: 50, page: 1, window: '24h' });
    const bytes = Buffer.byteLength(JSON.stringify(page50), 'utf8');

    assert.ok(bytes < 65 * 1024, `page_50 at 450 keywords exceeded 65 KiB: ${bytes} B`);
    assert.deepEqual([page50.all_pins.length, page50.pagination.total, page50.pagination.total_pages, page50.pagination.has_next], [50, 60, 2, true]);
    assert.equal(page50.summary.total_keywords, 450);
    assert.equal('seasonality' in page50, false, 'Retired seasonality must be absent');
    assert.equal('keyword_counts' in page50.summary, false, 'Decoupled keyword_counts must be absent from /crossover');
    assert.ok(Array.isArray(page50.top_creators) && page50.top_creators.length > 0, 'top_creators must remain intact');
    for (const p of page50.all_pins) {
      assert.ok(Array.isArray(p.visual_annotations) && p.visual_annotations.length === 9, 'Every pin must preserve up to 9 visual annotations');
    }
  });

  it('2. GET /api/folders/:id/keywords?fields=slim serves > 500 keywords paginated & searchable under < 65 KiB and rejects non-slim fields', async () => {
    const kws650 = Array.from({ length: 650 }, (_, i) => ({
      id: 2001 + i,
      keyword: i < 40 ? `boho_100% rattan decor ${String(i + 1).padStart(2, '0')}` : `modern living space ${String(i + 1).padStart(3, '0')}`,
      pin_count: (i % 25) + 1
    }));
    const capturedSearchParams = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', is_default: true }];
      if (/FROM keyword_folders\b/i.test(q) && /WHERE id =/i.test(q)) return [{ id: 10, workspace_id: 1, name: '650-KW Camp', metadata: {} }];
      if (/FROM keyword_folder_items i/i.test(q) && /COUNT\(\*\) OVER\(\)/i.test(q)) {
        const likeArg = vals.find((v) => typeof v === 'string' && v.startsWith('%') && v.endsWith('%'));
        if (likeArg) capturedSearchParams.push(likeArg);
        const filtered = likeArg
          ? kws650.filter((k) => k.keyword.toLowerCase().includes(likeArg.slice(1, -1).replace(/\\([%_\\])/g, '$1').toLowerCase()))
          : kws650;
        const limitVal = Number(vals[vals.length - 2]) || 500;
        const offsetVal = Number(vals[vals.length - 1]) || 0;
        return filtered.slice(offsetVal, offsetVal + limitVal).map((r) => ({ ...r, total_count: filtered.length }));
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const p1 = await app.inject({ method: 'GET', url: '/api/folders/10/keywords?fields=slim&limit=500&offset=0', headers: AUTH(1) });
      assert.equal(p1.statusCode, 200, p1.body);
      assert.ok(Buffer.byteLength(p1.body, 'utf8') < 65 * 1024, `Slim keywords 500-row page exceeded 65 KiB: ${Buffer.byteLength(p1.body, 'utf8')} B`);
      const b1 = p1.json();
      assert.deepEqual([b1.fields, b1.total, b1.limit, b1.offset, b1.total_pages, b1.has_more, b1.keywords.length], ['slim', 650, 500, 0, 2, true, 500]);

      const searchRes = await app.inject({ method: 'GET', url: '/api/folders/10/keywords?fields=slim&q=boho_100%25&limit=25&page=1', headers: AUTH(1) });
      assert.equal(searchRes.statusCode, 200, searchRes.body);
      assert.equal(capturedSearchParams[0], '%boho\\_100\\%%', 'ILIKE wildcards _ and % must be escaped');
      assert.deepEqual([searchRes.json().total, searchRes.json().keywords.length, searchRes.json().has_more], [40, 25, true]);

      const badFields = await app.inject({ method: 'GET', url: '/api/folders/10/keywords?fields=full', headers: AUTH(1) });
      assert.equal(badFields.statusCode, 400);
    } finally {
      await app.close();
    }
  });

  it('3. Idempotency-Key (replay, 409 conflict, in-progress guard, WS isolation) + dedupActiveFolderWindowHours across intake, discover & cluster/hunt', async () => {
    _resetIdempotencyStoresForTest();

    // 3a. Single-flight in-progress guard + conflict + coalesce behavior on createIdempotencyStore
    const store = createIdempotencyStore({ maxEntries: 50, ttlMs: 60_000 });
    let releaseFirst;
    const firstGate = new Promise((r) => { releaseFirst = r; });
    let execCount = 0;
    const pFirst = store.execute({ workspaceId: 1, scope: 'POST:/test', key: 'idem-inflight-1', fingerprint: 'fpA' }, async () => {
      execCount += 1;
      await firstGate;
      return { status: 202, body: { success: true, run_id: 501 } };
    });
    const inProg = await store.execute({ workspaceId: 1, scope: 'POST:/test', key: 'idem-inflight-1', fingerprint: 'fpA' }, async () => {
      execCount += 1;
      return { status: 202, body: { success: true, run_id: 999 } };
    });
    assert.deepEqual([inProg.status, inProg.inProgress, inProg.body.code, inProg.headers['Retry-After']], [409, true, 'IDEMPOTENCY_IN_PROGRESS', '2']);
    const pCoalesce = store.execute({ workspaceId: 1, scope: 'POST:/test', key: 'idem-inflight-1', fingerprint: 'fpA', onInProgress: 'coalesce' }, async () => {
      execCount += 1;
      return { status: 202, body: { success: true, run_id: 888 } };
    });
    releaseFirst();
    const [rFirst, rCoal] = await Promise.all([pFirst, pCoalesce]);
    assert.deepEqual([execCount, rFirst.replayed, rCoal.replayed, rCoal.body.run_id], [1, false, true, 501]);

    // 3b. End-to-end HTTP Idempotency-Key & dedupActiveFolderWindowHours across all 3 fan-out routes
    let runSeq = 700;
    const seenDedupCalls = [];
    const routeSql = createMockSql((q, vals) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', is_default: true }, { id: 2, name: 'WS2', is_default: false }];
      if (/FROM workspace_settings\b/i.test(q)) {
        const wid = Number(vals[0] || 1);
        return [{ workspace_id: wid, default_serp_top_n: 25, execution_mode: 'fleet', guest_only_discovery: false, extraction_targets: {}, pin_graph_rules: {} }];
      }
      if (/FROM keyword_folders\b/i.test(q)) {
        const fid = Number(vals[0] || 10);
        const wid = Number(vals[1] || 1);
        return [{ id: fid, workspace_id: wid, name: `Camp ${fid}`, serp_top_n: 25, serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, metadata: {} }];
      }
      if (/FROM newborn_keyword_clusters\b/i.test(q)) {
        return [{ id: 88, workspace_id: 1, folder_id: 10, seed_keyword: 'oak bench', country: 'US', keywords: ['oak bench'] }];
      }
      if (/INSERT INTO tracked_keywords\b/i.test(q)) return [{ id: 301, keyword: 'oak bench', canonical_keyword: 'oak-bench', category: 'General', metadata: {}, was_inserted: true }];
      if (/INSERT INTO newborn_runs\b/i.test(q)) {
        if (/MAKE_INTERVAL\(hours =>/i.test(q)) seenDedupCalls.push({ sql: q, vals: [...vals] });
        return [{ id: ++runSeq, workspace_id: Number(vals[0] || 1), folder_id: 10, run_type: 'discovery', status: 'queued', execution_mode: 'fleet', shards_total: 4 }];
      }
      return [];
    });

    const app = makeTestApp({ sql: routeSql, env: GH_ENV });
    let ghCount = 0;
    try {
      await withMockedGlobalFetch(async () => { ghCount += 1; return new Response(null, { status: 204 }); }, async () => {
        for (const [label, url, payload, diffPayload, expectedStatus] of [
          ['intake', '/api/keywords/intake', { keywords: ['oak bench'], folder_id: 10, run_expansion: false, run_serp: false, run_newborn: true, dedup_active_folder_window_hours: 4 }, { keywords: ['cedar chair'], folder_id: 10, run_expansion: false, run_serp: false, run_newborn: true }, 200],
          ['discover', '/api/newborn/discover', { keywords: ['oak bench'], folder_id: 10, dedup_active_folder_window_hours: 6 }, { keywords: ['linen rug'], folder_id: 10 }, 202],
          ['cluster/hunt', '/api/newborn/cluster/hunt', { cluster_id: 88, folder_id: 10, keywords: ['oak bench'], dedup_active_folder_window_hours: 3 }, { cluster_id: 88, folder_id: 10, keywords: ['velvet sofa'] }, 202]
        ]) {
          const key = `idem-${label.replace('/', '-')}-ws1`;
          const preGh = ghCount;
          const r1 = await app.inject({ method: 'POST', url, headers: AUTH(1, { 'Idempotency-Key': key }), payload });
          assert.equal(r1.statusCode, expectedStatus, `${label} first call failed: ${r1.body}`);
          const afterFirstGh = ghCount;
          assert.equal(afterFirstGh - preGh, 1, `${label} first call must dispatch exactly 1 workflow`);
          const r2 = await app.inject({ method: 'POST', url, headers: AUTH(1, { 'Idempotency-Key': key }), payload });
          assert.equal(r2.statusCode, expectedStatus, `${label} replay failed: ${r2.body}`);
          assert.equal(r2.headers['x-idempotent-replay'], 'true', `${label} must set X-Idempotent-Replay: true`);
          assert.equal(ghCount, afterFirstGh, `${label} replay must NOT fire a duplicate GitHub workflow dispatch`);

          const rConflict = await app.inject({ method: 'POST', url, headers: AUTH(1, { 'Idempotency-Key': key }), payload: diffPayload });
          assert.deepEqual([rConflict.statusCode, rConflict.json().code], [409, 'IDEMPOTENCY_KEY_CONFLICT'], `${label} mismatched payload must return 409`);

          const rBadKey = await app.inject({ method: 'POST', url, headers: AUTH(1, { 'Idempotency-Key': 'bad key with spaces!' }), payload });
          assert.deepEqual([rBadKey.statusCode, rBadKey.json().code], [400, 'INVALID_IDEMPOTENCY_KEY'], `${label} invalid key must return 400`);
        }

        // Cross-workspace isolation: same Idempotency-Key on WS2 executes independently from WS1
        const preWs2Gh = ghCount;
        const rWs2 = await app.inject({
          method: 'POST', url: '/api/newborn/discover',
          headers: AUTH(2, { 'Idempotency-Key': 'idem-discover-ws1' }),
          payload: { keywords: ['oak bench'], folder_id: 20 }
        });
        assert.equal(rWs2.statusCode, 202);
        assert.equal(rWs2.headers['x-idempotent-replay'], undefined, 'WS2 must not replay WS1 cached response');
        assert.equal(ghCount - preWs2Gh, 1);
      });
      assert.equal(seenDedupCalls.length, 4, 'All 3 WS1 routes + WS2 default-window folder discover must emit MAKE_INTERVAL(hours => ...) dedup guard');
      assert.ok(seenDedupCalls[0].vals.includes(4) && seenDedupCalls[1].vals.includes(6) && seenDedupCalls[2].vals.includes(3) && seenDedupCalls[3].vals.includes(6));
    } finally {
      _resetIdempotencyStoresForTest();
      await app.close();
    }
  });

  it('4. linkKeywordExpansionsOnIntakeTx uses MATERIALIZED kw_map, indexed UNION branch split, FOR UPDATE ORDER BY id ASC & IS DISTINCT FROM', async () => {
    const expSql = createMockSql((q) => {
      if (/UPDATE keyword_expansions ke/i.test(q)) {
        return [{ id: 501, prev_folder_id: null, prev_seed_keyword_id: null, prev_tracked_keyword_id: null }];
      }
      return [];
    });
    const out = await linkKeywordExpansionsOnIntakeTx(expSql, {
      workspaceId: 1,
      folderId: 10,
      clusterId: 88,
      registeredKeywords: [{ id: 301, keyword: 'Oak Bench' }, { id: 302, keyword: 'Rattan Lamp' }]
    });
    assert.deepEqual([out.updatedCount, out.priorExpansions.length, out.priorExpansions[0].id], [1, 1, 501]);
    const sqlText = expSql.calls[0]?.sql || '';
    assert.match(sqlText, /WITH kw_map AS MATERIALIZED/i);
    assert.match(sqlText, /ke\.cluster_id =/i);
    assert.match(sqlText, /\bUNION\b/i);
    assert.match(sqlText, /LOWER\(ke\.seed_term\) = ANY/i);
    assert.match(sqlText, /ORDER BY ke\.id ASC[\s\S]*FOR UPDATE/i);
    assert.match(sqlText, /IS DISTINCT FROM/i);
  });

  it('5. estimateApproxBytes() accurately measures realistic 5,000-pin objects & crossoverViewCache enforces single-folder isolation in FOLDER_EXACT_CACHES', async () => {
    const pins5k = Array.from({ length: 5000 }, (_, i) => ({
      pin_id: String(920000000001 + i),
      title: `Minimalist Nordic Kitchen Cabinet Organization Guide #${i + 1}`,
      domain: `nordicdesign${i % 20}.example.com`,
      destination_url: `https://nordicdesign${i % 20}.example.com/blog/kitchen-${i + 1}`,
      image_url: `https://i.pinimg.com/736x/11/22/33/${String(i).padStart(32, 'f')}.jpg`,
      save_count: 1500 + i,
      repin_count: 250 + (i % 100),
      visual_annotations: ['Nordic Kitchen', 'Cabinet Storage', 'Minimalist Home', 'Wood Countertop'],
      rankings: [{ keyword_id: 100 + (i % 50), keyword: `nordic kitchen ${i % 50}`, rank_position: (i % 25) + 1 }]
    }));
    const actualBytes = Buffer.byteLength(JSON.stringify(pins5k), 'utf8');
    const t0 = performance.now();
    const estBytes = estimateApproxBytes('ws:1:folder:10', { all_pins: pins5k });
    const elapsedMs = performance.now() - t0;

    assert.ok(actualBytes > 1_500_000, `Expected >1.5 MB realistic 5k-pin JSON payload, got ${actualBytes}`);
    assert.ok(estBytes >= actualBytes * 0.5 && estBytes <= actualBytes * 3.0, `estimateApproxBytes (${estBytes}) drifted outside 0.5x..3.0x of actual (${actualBytes})`);
    assert.ok(elapsedMs < 150, `estimateApproxBytes on 5,000 pins must complete rapidly (got ${elapsedMs.toFixed(1)}ms)`);

    // Single-folder isolation of crossoverViewCache in FOLDER_EXACT_CACHES (folder 10 vs prefix-trap 100 vs WS2 folder 10)
    invalidateWorkspaceCaches(null);
    let sqlCalls = 0;
    const cxSql = createMockSql((q, vals) => {
      sqlCalls += 1;
      if (/FROM keyword_folders\b/i.test(q)) {
        const fid = Number(vals[0] || 10);
        const wid = Number(vals[1] || 1);
        return [{ id: fid, workspace_id: wid, name: `F${fid}`, metadata: {} }];
      }
      if (/FROM keyword_folder_items/i.test(q)) return [{ id: 1, keyword: 'cozy lamp' }];
      return [];
    });

    await calculateFolderCrossover(cxSql, 10, { workspaceId: 1, limit: 25, window: '24h' });
    await calculateFolderCrossover(cxSql, 100, { workspaceId: 1, limit: 25, window: '24h' });
    await calculateFolderCrossover(cxSql, 10, { workspaceId: 2, limit: 25, window: '24h' });
    assert.equal(getWorkspaceCacheRegistryStats().caches.crossoverViewCache?.entries, 3);

    const warmBefore = sqlCalls;
    await calculateFolderCrossover(cxSql, 10, { workspaceId: 1, limit: 25, window: '24h' });
    await calculateFolderCrossover(cxSql, 100, { workspaceId: 1, limit: 25, window: '24h' });
    await calculateFolderCrossover(cxSql, 10, { workspaceId: 2, limit: 25, window: '24h' });
    assert.equal(sqlCalls, warmBefore, 'All 3 warm views must hit crossoverViewCache with 0 SQL');

    // Evict ONLY (ws=1, folder=10) via invalidateFolderCache -> preserves folder=100 (prefix trap) & ws=2 folder=10
    invalidateFolderCache(10, 1);
    assert.equal(getWorkspaceCacheRegistryStats().caches.crossoverViewCache?.entries, 2);
    const postEvictBefore = sqlCalls;
    await calculateFolderCrossover(cxSql, 100, { workspaceId: 1, limit: 25, window: '24h' });
    await calculateFolderCrossover(cxSql, 10, { workspaceId: 2, limit: 25, window: '24h' });
    assert.equal(sqlCalls, postEvictBefore, 'Sibling folder 100 & WS2 folder 10 must remain warm in crossoverViewCache');

    await calculateFolderCrossover(cxSql, 10, { workspaceId: 1, limit: 25, window: '24h' });
    assert.ok(sqlCalls > postEvictBefore, 'Evicted folder 10 must re-query SQL');
    assert.equal(getWorkspaceCacheRegistryStats().caches.crossoverViewCache?.entries, 3);

    // Same single-folder isolation via invalidateWorkspaceCaches(1, { folderId: 10 })
    invalidateWorkspaceCaches(1, { folderId: 10 });
    assert.equal(getWorkspaceCacheRegistryStats().caches.crossoverViewCache?.entries, 2);
    invalidateWorkspaceCaches(null);
  });
});
