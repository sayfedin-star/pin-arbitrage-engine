/**
 * tests/73-phase2-taxonomy.test.mjs
 *
 * Phase 2 Pillar 2A-Part2 Behavioral & Stress Suite (< 500 LOC, 0 node:fs, 0 public IPv4):
 * - 73A: 5-surface purity, fail-closed 400s, SET LOCAL jit = off, 3-tier Include-Related precedence
 * - 73B: Annotated 404/410 pin inclusion, live-only velocity (null excluded), 0-ann tombstone exclusion
 * - 73C: 100-tag Apriori Pairs & Triplets, lexical dedup, Honest Anchor Volume, CPU-scaled < 35ms / < 15ms / < 10ms timing
 * - 73D: 1:1 Pin Inspector parity (warm slug index + cold SQL), 100 tags, Creation Method, Removed · 404, Last Synced
 * - 73E: 2,000-term fat-breadcrumb < 125 KiB lock, net <= 0 HTML delta (< 245 KiB), UI persistence & 0 silent fetches
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { renderTaxonomyStudioHtml } from '../src/ui/shared/taxonomy-studio-view.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { CANONICAL_TAXONOMY_SURFACES } from '../src/modules/keywords/taxonomy-sql-shared.mjs';
import { buildSurfacePinsUnionSql } from '../src/modules/keywords/campaign-taxonomy-surface-sql.mjs';
import { indexAndMineScopedPins } from '../src/modules/keywords/scoped-taxonomy-apriori.mjs';
import { formatMinedTuplesWithTaxonomy } from '../src/modules/keywords/scoped-taxonomy-tuples.mjs';
import { formatScopedTaxonomyPinCard } from '../src/modules/keywords/scoped-taxonomy-sql.mjs';
import { getCampaignTaxonomyIntelligence, getCampaignTaxonomyPins } from '../src/modules/keywords/campaign-taxonomy-service.mjs';
import { getKeywordTaxonomyIntelligence, getKeywordTaxonomyPins, invalidateKeywordTaxonomyCache } from '../src/modules/keywords/keyword-taxonomy-service.mjs';
import { invalidateFolderCache, invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TWO_WS = [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
const H = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });

function makeTxAwareMockSql(handler) {
  const base = createMockSql(handler);
  base.begin = async (fn) => await fn(base);
  return base;
}

describe('73A. 5-Surface Topic Purity, Fail-Closed 400s, SET LOCAL jit=off & 3-Tier Include-Related Precedence', () => {
  it('enforces exact 5 canonical surfaces, rejects retired surfaces & bad booleans with 400, disables JIT per tx, and resolves 3-tier Include-Related', async () => {
    assert.deepEqual(CANONICAL_TAXONOMY_SURFACES, ['all', 'active_serp', 'displaced_vault', 'newborn', 'related']);
    invalidateWorkspaceCaches(1);

    let folderMeta = { taxonomy_scope_include_related: false };
    let wsIncludeRelated = true;
    const sql = makeTxAwareMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WS;
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Pure Camp', metadata: folderMeta }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: { taxonomy_scope_include_related: wsIncludeRelated } }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, term: 'ceramic mug', slug: 'ceramic-mug' }];
      if (/AS row_kind/i.test(q)) {
        return [{ row_kind: 'counts', all_count: 1, active_serp_count: 1, displaced_vault_count: 0, newborn_count: 0, related_count: 0, zero_annotation_pins_count: 0 }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      // Retired surfaces fail closed with HTTP 400 on BOTH Campaign & Keyword endpoints
      for (const badSurf of ['organic_serp', 'creators', 'promoted_ads', 'vault', 'serp', 'promoted', 'ads']) {
        assert.equal((await app.inject({ method: 'GET', url: `/api/folders/12/taxonomy?surface=${badSurf}`, headers: H(1) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'GET', url: `/api/keywords/71/taxonomy?surface=${badSurf}`, headers: H(1) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'GET', url: `/api/keywords/71/taxonomy/pins?surface=${badSurf}`, headers: H(1) })).statusCode, 400);
      }
      // Invalid non-boolean include_related fails closed with HTTP 400 on Keyword endpoints & service
      assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/71/taxonomy?include_related=maybe', headers: H(1) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/71/taxonomy/pins?include_related=yes', headers: H(1) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/71/taxonomy?folder_id=abc', headers: H(1) })).statusCode, 400);
      await assert.rejects(() => getCampaignTaxonomyIntelligence(sql, 12, { workspaceId: 1, includeRelated: 'bogus' }), (e) => e.status === 400);

      // 3-tier precedence: (1) folder override false beats workspace default true
      const rFolder = await getCampaignTaxonomyIntelligence(sql, 12, { workspaceId: 1, surface: 'all', refresh: true });
      assert.deepEqual([rFolder.include_related, rFolder.include_related_source], [false, 'campaign_folder']);
      // (2) explicit query param true overrides folder false
      const rExplicit = await getCampaignTaxonomyIntelligence(sql, 12, { workspaceId: 1, surface: 'all', includeRelated: true, refresh: true });
      assert.deepEqual([rExplicit.include_related, rExplicit.include_related_source], [true, 'query']);
      // (3) folder without override falls back to workspace discovery default (false)
      folderMeta = {}; wsIncludeRelated = false;
      const rWs = await getCampaignTaxonomyIntelligence(sql, 12, { workspaceId: 1, surface: 'all', refresh: true });
      assert.deepEqual([rWs.include_related, rWs.include_related_source], [false, 'workspace_default']);
      // (4) Keyword Studio with folder_id honors folder override
      folderMeta = { taxonomy_scope_include_related: true }; wsIncludeRelated = false;
      const rKwFolder = await app.inject({ method: 'GET', url: '/api/keywords/71/taxonomy?folder_id=12&refresh=true', headers: H(1) });
      assert.equal(rKwFolder.statusCode, 200);
      assert.deepEqual([rKwFolder.json().include_related, rKwFolder.json().include_related_source], [true, 'campaign_folder']);

      // Verify SET LOCAL jit = off ran inside transaction AND 0 Creators/Promoted Ads/Watchlist in Taxonomy pin-universe unions
      const allSql = sql.calls.map((c) => c.sql).join('\n');
      const rawUnionsSql = sql.calls.filter((c) => /WITH\s+raw_union AS/i.test(c.sql)).map((c) => c.sql.split(/pin_raw AS/i)[0]).join('\n');
      const campUnionSql = buildSurfacePinsUnionSql(sql, { fid: 12, wid: 1, surface: 'all', includeRelated: true }).text;
      assert.match(allSql, /SET LOCAL jit = off/i, 'Read transaction must disable PostgreSQL JIT locally');
      for (const banned of ['folder_competitor_items', 'competitor_board_pins', 'workspace_creator_tracked_pins', 'keyword_serp_promoted_pins', 'ww.notes', "'creators'::text", "'promoted_ads'::text", "'organic_serp'::text"]) {
        assert.equal(rawUnionsSql.includes(banned), false, `Purged token ${banned} must never appear in taxonomy pin universe union`);
      }
      assert.equal(campUnionSql.includes('workspace_watchlist'), false, 'Campaign taxonomy pin universe must never touch workspace_watchlist');
      // Verify single-pass universe query (exact 1 universe SQL per cold load, NOT 5 parallel scans)
      sql.calls.length = 0;
      await getCampaignTaxonomyIntelligence(sql, 12, { workspaceId: 1, surface: 'active_serp', refresh: true });
      const universeCalls = sql.calls.filter((c) => /AS row_kind/i.test(c.sql));
      assert.equal(universeCalls.length, 1, 'Cold load must execute ONE single-pass universe scan');
    } finally {
      invalidateWorkspaceCaches(1);
      await app.close();
    }
  });
});

describe('73B. Annotated 404/410 Tombstoned Pin Inclusion, Live-Only Velocity & 0-Annotation Isolation', () => {
  it('includes annotated tombstones across non-active surfaces, excludes null velocity from sums/avgs, and preserves historical saves', async () => {
    invalidateFolderCache();
    const sql = makeTxAwareMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 22, workspace_id: 1, name: 'Tomb Camp', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: {} }];
      if (/AS row_kind/i.test(q)) {
        return [
          { row_kind: 'counts', all_count: 4, active_serp_count: 2, displaced_vault_count: 1, newborn_count: 1, related_count: 0, zero_annotation_pins_count: 1, tombstoned_annotated_pins_count: 1 },
          // Pin 1: Live with velocity 20, saves 500
          { row_kind: 'pin', pin_id: '810000000001', kw_ids: [1, 2], surfaces: ['active_serp'], is_tombstoned: false, rank_position: 1, title: 'Live Mug A', domain: 'clay.example', save_count: 500, daily_save_velocity: 20, visual_annotations: ['Ceramic Mug', 'Stoneware Cup', 'Boho Kitchen'] },
          // Pin 2: Live with NULL Day-1 velocity (must NOT dilute velocity avg!), saves 300
          { row_kind: 'pin', pin_id: '810000000002', kw_ids: [1], surfaces: ['active_serp'], is_tombstoned: false, rank_position: 2, title: 'Live Mug Day1', domain: 'pottery.example', save_count: 300, daily_save_velocity: null, is_day1_blocked: true, visual_annotations: ['Ceramic Mug', 'Stoneware Cup', 'Boho Kitchen'] },
          // Pin 3: Confirmed 404 tombstoned pin WITH annotations -> included in all/displaced_vault, saves preserved, velocity NULL, counted in tombstoned_count
          { row_kind: 'pin', pin_id: '810000000003', kw_ids: [2], surfaces: ['displaced_vault'], is_tombstoned: true, displaced_rank: 3, title: 'Removed 404 Mug', domain: 'archive.example', save_count: 1000, daily_save_velocity: 999, deleted_status: 'archived_404', deleted_at: '2026-12-01T00:00:00Z', last_scraped_at: '2026-12-02T00:00:00Z', creation_method: 'api', visual_annotations: ['Ceramic Mug', 'Stoneware Cup', 'Boho Kitchen'] },
          // Pin 4: Live 0-annotation pin
          { row_kind: 'pin', pin_id: '810000000004', kw_ids: [1], surfaces: ['newborn'], is_tombstoned: false, title: 'Unscraped Live Pin', domain: 'fresh.example', save_count: 50, daily_save_velocity: 4, visual_annotations: [] }
        ];
      }
      if (/FROM trends_cache/i.test(q)) {
        return [
          { filter_key: 'ceramic-mug', payload: { mapped: true, interest_id: '101', search_volume: 120000, seo_breadcrumbs: ['Home', 'Kitchen', 'Ceramic Mug'] } },
          { filter_key: 'stoneware-cup', payload: { mapped: true, interest_id: '102', search_volume: 45000, seo_breadcrumbs: ['Home', 'Kitchen', 'Stoneware Cup'] } },
          { filter_key: 'ceramic-mug-stoneware-cup', payload: { mapped: true, interest_id: '103', search_volume: 18500, seo_breadcrumbs: ['Home', 'Kitchen'] } },
          { filter_key: 'boho-kitchen', payload: { mapped: true, interest_id: '104', search_volume: 85000, seo_breadcrumbs: ['Home', 'Kitchen', 'Boho Kitchen'] } }
        ];
      }
      return [];
    });

    const intel = await getCampaignTaxonomyIntelligence(sql, 22, { workspaceId: 1, surface: 'all', refresh: true });
    // SQL routes tombstoned SERP pins out of active_serp and into displaced_vault, and rejects 0-annotation tombstones
    const uniSql = sql.calls.find((c) => /AS row_kind/i.test(c.sql)).sql;
    assert.match(uniSql, /in_active_serp/i);
    assert.match(uniSql, /in_displaced_vault/i);
    assert.match(uniSql, /NOT cp\.is_tombstoned AND NOT cp\.has_annotations/i, '0-annotation counter must exclude tombstoned pins');

    const topMug = intel.tabs.top_interests.find((r) => r.slug === 'ceramic-mug');
    assert.deepEqual([topMug.pin_count, topMug.tombstoned_count, topMug.daily_save_velocity], [3, 1, 20]);

    // 2-Tag Pair: 3 pins (1 tombstoned), live-only velocity sum=20 avg=20 (NOT 20/3=6.7!), preserved total_saves=1800 avg_saves=600, 3 domains, 2 kw, Direct anchor vol
    const pair = intel.tabs.pairs_triplets.pairs.find((p) => p.slugs.includes('ceramic-mug') && p.slugs.includes('stoneware-cup'));
    assert.ok(pair, 'Expected ceramic-mug + stoneware-cup pair');
    assert.deepEqual(
      [pair.pin_count, pair.tombstoned_count, pair.daily_save_velocity, pair.velocity_avg, pair.total_saves, pair.avg_saves, pair.domain_count, pair.kw_count, pair.anchor_volume, pair.anchor_volume_source],
      [3, 1, 20, 20, 1800, 600, 3, 2, 18500, 'direct']
    );

    // 3-Tag Triplet: Honest constituent peak-tag fallback (120000 from Ceramic Mug — NEVER summed 120000+45000+85000!)
    const triplet = intel.tabs.pairs_triplets.triplets[0];
    assert.ok(triplet && triplet.slugs.length === 3);
    assert.deepEqual(
      [triplet.pin_count, triplet.tombstoned_count, triplet.daily_save_velocity, triplet.velocity_avg, triplet.total_saves, triplet.anchor_volume, triplet.anchor_volume_source, triplet.anchor_volume_label],
      [3, 1, 20, 20, 1800, 120000, 'constituent', 'Ceramic Mug']
    );

    // Zero-annotation inspector returns strictly live Pin 4 (0 tombstones)
    const zPins = await getCampaignTaxonomyPins(sql, 22, { workspaceId: 1, surface: 'all', mode: 'zero_annotations' });
    assert.deepEqual(zPins.pins.map((p) => p.pin_id), ['810000000004']);
    invalidateFolderCache();
  });
});

describe('73C. 100-Tag Apriori Mining, Lexical Dedup & Cold/Warm Latency Budgets (< 35ms / < 15ms / < 10ms scaled)', () => {
  it('mines tag #95 + tag #100 (zero 8/12-tag truncation), suppresses lexical subsets, and hits latency targets', async () => {
    // 1. 100-tag per-pin mining + lexical token-subset dedup
    const deepAnns = Array.from({ length: 100 }, (_, idx) => {
      if (idx === 0) return 'Dinner';
      if (idx === 1) return 'Easy Dinner';
      if (idx === 2) return 'Easy Chicken Dinner';
      if (idx === 94) return 'Copper Skillet';
      if (idx === 99) return 'Cast Iron';
      return `Unique Filler ${idx}`;
    });
    const deepPins = [
      { pin_id: '101', save_count: 100, daily_save_velocity: 10, domain: 'a.com', kw_ids: [1], visual_annotations: deepAnns },
      { pin_id: '102', save_count: 200, daily_save_velocity: 14, domain: 'b.com', kw_ids: [1, 2], visual_annotations: deepAnns }
    ];
    const deepMined = indexAndMineScopedPins(deepPins, { totalScopedPins: 2, includeKwCount: true });
    assert.equal(deepMined.singleTags.length, 100, 'Must extract all 100 unique tags per pin');
    assert.ok(deepMined.rawPairs.some((p) => p.slugs.includes('copper-skillet') && p.slugs.includes('cast-iron')), 'Must mine pair formed by tag #95 and tag #100');
    assert.equal(deepMined.rawPairs.some((p) => p.slugs.includes('dinner') && p.slugs.includes('easy-dinner')), false, 'Must suppress dinner + easy-dinner substring pair');
    assert.equal(deepMined.rawPairs.some((p) => p.slugs.includes('easy-dinner') && p.slugs.includes('easy-chicken-dinner')), false, 'Must suppress easy-dinner + easy-chicken-dinner token-subset pair');

    // Honest Anchor Volume: 'none' when neither direct nor constituents are mapped
    const noVol = formatMinedTuplesWithTaxonomy(deepMined.rawPairs.slice(0, 1), new Map(), { totalScopedPins: 2, tupleSize: 2 });
    assert.deepEqual([noVol[0].anchor_volume, noVol[0].anchor_volume_source], [null, 'none']);

    // 2. Latency targets (monotonic CPU-scaled): 1,000-pin (< 35ms), 120-pin (< 15ms), warm slice (< 10ms, 0 DB queries)
    const makePins = (numPins, avgTags, vocabSize) => {
      const vocab = Array.from({ length: vocabSize }, (_, i) => `interest${i} style${i % 50}`);
      let seed = 987654321;
      const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
      return Array.from({ length: numPins }, (_, p) => {
        const cnt = (p % 10 === 0) ? 100 : avgTags;
        const base = (p % 12) * Math.floor(vocabSize / 15);
        return {
          pin_id: String(700000000000 + p), title: `Pin ${p}`, domain: `d${p % 30}.com`,
          kw_ids: [1 + (p % 10)], save_count: 100 + p, daily_save_velocity: p % 5 === 0 ? null : (p % 30) + 1,
          is_tombstoned: p % 20 === 0,
          visual_annotations: Array.from({ length: cnt }, () => ({ name: vocab[(rand() < 0.35 ? Math.floor(Math.pow(rand(), 2.5) * 160) : (base + Math.floor(Math.pow(rand(), 1.8) * 240))) % vocabSize] }))
        };
      });
    };
    // 3 V8 JIT warmup passes + monotonic unclamped JS CPU baseline calibration (identical in CI and locally)
    const JS_REF_MS = 3.0;
    const measureJsCpuBaselineMs = () => {
      const work = () => {
        const m = new Map();
        let acc = 0;
        for (let i = 0; i < 25000; i++) { const k = `k_${i & 1023}`; const v = (m.get(k) || 0) + 1; m.set(k, v); acc = (acc + v) | 0; }
        return acc;
      };
      work();
      work();
      let best = Infinity;
      for (let r = 0; r < 5; r++) { const t0 = performance.now(); const ok = work(); const dt = performance.now() - t0; if (ok > 0 && dt < best) best = dt; }
      return best;
    };
    const bestOf5Ms = (fn) => {
      let best = Infinity;
      let last;
      for (let i = 0; i < 5; i++) {
        invalidateFolderCache();
        const t0 = performance.now();
        last = fn();
        const dt = performance.now() - t0;
        if (dt < best) best = dt;
      }
      return { bestMs: best, result: last };
    };
    const camp1000 = makePins(1000, 30, 1200);
    const kw120 = makePins(120, 35, 450);
    for (let w = 0; w < 3; w++) indexAndMineScopedPins(camp1000, { totalScopedPins: 1000, includeKwCount: true });
    for (let w = 0; w < 2; w++) indexAndMineScopedPins(kw120, { totalScopedPins: 120, includeKwCount: false });
    const jsBaseMs = measureJsCpuBaselineMs();
    const jsScale = Math.min(4.0, Math.max(1.0, jsBaseMs / JS_REF_MS));
    const campCeilingMs = 35 * jsScale;
    const kwCeilingMs = 15 * jsScale;
    const warmCeilingMs = 10 * jsScale;

    const { bestMs: campMs, result: rCamp } = bestOf5Ms(() => indexAndMineScopedPins(camp1000, { totalScopedPins: 1000, includeKwCount: true }));
    const { bestMs: kwMs, result: rKw } = bestOf5Ms(() => indexAndMineScopedPins(kw120, { totalScopedPins: 120, includeKwCount: false }));
    assert.ok(rCamp.rawPairs.length > 0 && rCamp.rawTriplets.length > 0 && rKw.rawPairs.length > 0);
    assert.ok(campMs < campCeilingMs, `1,000-pin Apriori mine best-of-5 took ${campMs.toFixed(1)}ms (ceiling < ${campCeilingMs.toFixed(1)}ms, jsBase=${jsBaseMs.toFixed(2)}ms, scale=${jsScale.toFixed(2)}x)`);
    assert.ok(kwMs < kwCeilingMs, `120-pin single-keyword Apriori mine best-of-5 took ${kwMs.toFixed(1)}ms (ceiling < ${kwCeilingMs.toFixed(1)}ms, jsBase=${jsBaseMs.toFixed(2)}ms, scale=${jsScale.toFixed(2)}x)`);

    // Warm server-cached slicing (best-of-5 < 10*jsScale ms, 0 extra DB queries, deterministic payload parity)
    invalidateFolderCache();
    let uniCalls = 0;
    const warmSql = makeTxAwareMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 33, workspace_id: 1, name: 'Warm', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: {} }];
      if (/AS row_kind/i.test(q)) {
        uniCalls += 1;
        return [{ row_kind: 'counts', all_count: 120, active_serp_count: 120, displaced_vault_count: 0, newborn_count: 0, related_count: 0, zero_annotation_pins_count: 0 }, ...kw120.map((p) => ({ row_kind: 'pin', ...p, surfaces: ['active_serp'] }))];
      }
      return [];
    });
    await getCampaignTaxonomyIntelligence(warmSql, 33, { workspaceId: 1, surface: 'all', refresh: true });
    assert.equal(uniCalls, 1);
    const warmOpts = { workspaceId: 1, surface: 'all', tab: 'pairs', pairsMode: 'triplets', tabSort: 'lift', tabPage: 1, tabLimit: 40, q: 'interest' };
    let warmRef = null;
    for (let w = 0; w < 3; w++) warmRef = await getCampaignTaxonomyIntelligence(warmSql, 33, warmOpts);
    const warmRefJson = JSON.stringify(warmRef);
    let warmMs = Infinity;
    let warmSlice = null;
    for (let i = 0; i < 5; i++) {
      const tw0 = performance.now();
      warmSlice = await getCampaignTaxonomyIntelligence(warmSql, 33, warmOpts);
      const dt = performance.now() - tw0;
      if (dt < warmMs) warmMs = dt;
      assert.equal(JSON.stringify(warmSlice), warmRefJson, 'Warm cached slice must return identical deterministic payload');
    }
    assert.equal(uniCalls, 1, 'Warm tab/search/sort/page slice must run 0 extra universe DB queries');
    assert.ok(warmMs < warmCeilingMs, `Warm cached slice best-of-5 took ${warmMs.toFixed(2)}ms (ceiling < ${warmCeilingMs.toFixed(2)}ms, jsBase=${jsBaseMs.toFixed(2)}ms, scale=${jsScale.toFixed(2)}x)`);
    assert.equal(warmSlice.tabs.pairs_triplets.active_mode, 'triplets');
    invalidateFolderCache();
  });
});

describe('73D. 1:1 Pin Inspector Parity (Warm & Cold Fallback), All 100 Tags, Creation Method & Removed · 404', () => {
  it('matches clicked single-term, pair & triplet counts 1:1 and renders all 100 tags without 12-tag truncation', async () => {
    invalidateFolderCache();
    const hundredTags = Array.from({ length: 100 }, (_, i) => `Artisan Tag ${i + 1}`);
    const pinsData = [
      { row_kind: 'pin', pin_id: '920000000001', surfaces: ['active_serp'], is_tombstoned: false, rank_position: 1, title: 'Live Pin 100 Tags', domain: 'studio.example', save_count: 420, daily_save_velocity: 15, creation_method: 'api', last_scraped_at: '2026-12-10T08:00:00Z', visual_annotations: hundredTags },
      { row_kind: 'pin', pin_id: '920000000002', surfaces: ['displaced_vault'], is_tombstoned: true, displaced_rank: 5, title: 'Removed Pin', domain: 'old.example', save_count: 910, daily_save_velocity: null, deleted_status: 'archived_404', deleted_at: '2026-12-09T00:00:00Z', last_scraped_at: '2026-12-09T12:00:00Z', creation_method: 'web', visual_annotations: ['Artisan Tag 1', 'Artisan Tag 2', 'Artisan Tag 3'] }
    ];
    const sql = makeTxAwareMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 44, workspace_id: 1, name: 'Parity Camp', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: {} }];
      if (/AS row_kind/i.test(q)) return [{ row_kind: 'counts', all_count: 2, active_serp_count: 1, displaced_vault_count: 1, newborn_count: 0, related_count: 0, zero_annotation_pins_count: 0 }, ...pinsData];
      if (/COUNT\(\*\) OVER\(\)::int AS total_matching/i.test(q)) return pinsData.map((p) => ({ ...p, total_matching: 2 }));
      return [];
    });

    const intel = await getCampaignTaxonomyIntelligence(sql, 44, { workspaceId: 1, surface: 'all', refresh: true });
    const termRow = intel.tabs.top_interests.find((r) => r.slug === 'artisan-tag-1');
    const pairRow = intel.tabs.pairs_triplets.pairs.find((r) => r.slugs.includes('artisan-tag-1') && r.slugs.includes('artisan-tag-2'));
    const tripletRow = intel.tabs.pairs_triplets.triplets.find((r) => r.slugs.includes('artisan-tag-1') && r.slugs.includes('artisan-tag-2') && r.slugs.includes('artisan-tag-3'));
    assert.deepEqual([termRow.pin_count, pairRow.pin_count, tripletRow.pin_count], [2, 2, 2]);

    // Warm cache Pin Inspector: 1:1 count parity with 0 SQL queries!
    const callsBeforeWarmPins = sql.calls.length;
    const termPins = await getCampaignTaxonomyPins(sql, 44, { workspaceId: 1, surface: 'all', tags: ['artisan-tag-1'], mode: 'all' });
    const pairPins = await getCampaignTaxonomyPins(sql, 44, { workspaceId: 1, surface: 'all', tags: pairRow.slugs, mode: 'all' });
    const tripPins = await getCampaignTaxonomyPins(sql, 44, { workspaceId: 1, surface: 'all', tags: tripletRow.slugs, mode: 'all' });
    assert.deepEqual([termPins.total, pairPins.total, tripPins.total], [2, 2, 2]);
    assert.equal(sql.calls.slice(callsBeforeWarmPins).filter((c) => /COUNT\(\*\) OVER/.test(c.sql)).length, 0, 'Warm Pin Inspector must resolve 100% from cached slug index');

    // Pin Card assertions: 100 unique tags (no 12-tag truncation!), Creation Method, Removed · 404, Last Synced
    const liveCard = tripPins.pins.find((p) => p.pin_id === '920000000001');
    const tombCard = tripPins.pins.find((p) => p.pin_id === '920000000002');
    assert.deepEqual([liveCard.visual_annotations.length, liveCard.creation_method, liveCard.is_tombstoned, liveCard.last_synced_at], [100, 'api', false, '2026-12-10T08:00:00.000Z']);
    assert.deepEqual([tombCard.is_tombstoned, tombCard.deleted_status, tombCard.daily_save_velocity, tombCard.creation_method, tombCard.last_synced_at], [true, 'archived_404', null, 'web', '2026-12-09T12:00:00.000Z']);

    // Cold-cache fallback uses normalized slug SQL (never @> display-label containment!)
    invalidateFolderCache(44, 1);
    const coldPins = await getCampaignTaxonomyPins(sql, 44, { workspaceId: 1, surface: 'all', tags: ['artisan-tag-1', 'artisan-tag-2'], mode: 'all' });
    assert.equal(coldPins.total, 2);
    const coldSql = sql.calls.filter((c) => /COUNT\(\*\) OVER/.test(c.sql)).pop().sql;
    assert.equal(coldSql.includes('pae_extract_annotation_tags'), false);
    assert.match(coldSql, /ANY\(\$\d+::text\[\]\)/i, 'Cold Pin Inspector fallback must intersect normalized slug arrays');

    // Direct card formatter retains all 100 unique tags even on mixed object/string annotations
    const formatted = formatScopedTaxonomyPinCard({ pin_id: '999', visual_annotations: hundredTags.map((t) => ({ name: t })), creation_method: 'mobile', last_scraped_at: '2026-12-11T00:00:00Z' });
    assert.deepEqual([formatted.visual_annotations.length, formatted.creation_method], [100, 'mobile']);

    // Keyword Pin Inspector cold fallback parity
    invalidateKeywordTaxonomyCache(1, 77);
    const kwPinSql = makeTxAwareMockSql((q) => {
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: {} }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ keyword_id: 77, term: 'artisan', slug: 'artisan' }];
      if (/COUNT\(\*\) OVER\(\)::int AS total_matching/i.test(q)) return pinsData.map((p) => ({ ...p, total_matching: 2 }));
      return [];
    });
    const kwPins = await getKeywordTaxonomyPins(kwPinSql, 77, { workspaceId: 1, surface: 'all', tags: ['artisan-tag-1', 'artisan-tag-2'], mode: 'all' });
    assert.deepEqual([kwPins.total, kwPins.pins.length], [2, 2]);
    invalidateKeywordTaxonomyCache(1, 77);
    invalidateFolderCache();
  });
});

describe('73E. < 125 KiB 2,000-Term Fat-Breadcrumb Lock, Net <= 0 HTML Delta, UI Persistence & 0 Silent Fetches', () => {
  it('enforces < 125 KiB wire lock, negative HTML delta (< 245 KiB), URL ?tab=triplets, Include-Related persistence & 0 silent taxonomy fetches', async () => {
    invalidateWorkspaceCaches(1);
    // 1. Dense 2,000-term overlapping stress test (>=40 pairs, >=40 triplets, >=40 unmapped, 4-level & 12-level fat breadcrumbs)
    const fatTags = Array.from({ length: 2000 }, (_, i) => `Ultra Long Descriptive Niche Interest Tag ${i}`);
    const stressPins = Array.from({ length: 25 }, (_, p) => ({
      row_kind: 'pin', pin_id: String(850000000000 + p), kw_ids: [1, 2], surfaces: ['active_serp'], is_tombstoned: false,
      title: `Stress Pin ${p}`, domain: `site${p}.example`, save_count: 500 + p, daily_save_velocity: 10 + p,
      visual_annotations: p < 20
        ? [...Array.from({ length: 20 }, (_, j) => fatTags[(p * 2 + j) % 45]), ...fatTags.slice(50 + p * 80, 50 + (p + 1) * 80)]
        : [...Array.from({ length: 30 }, (_, j) => fatTags[(p * 3 + j) % 45]), ...fatTags.slice(1650 + (p - 20) * 70, 1650 + (p - 19) * 70)]
    }));
    let breadcrumbDepth = 4;
    const stressSql = makeTxAwareMockSql((q) => {
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 55, workspace_id: 1, name: 'Stress Camp', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: {} }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ keyword_id: 88, term: 'stress niche', slug: 'stress-niche' }];
      if (/AS row_kind/i.test(q)) return [{ row_kind: 'counts', all_count: 25, active_serp_count: 25, displaced_vault_count: 0, newborn_count: 0, related_count: 0, zero_annotation_pins_count: 0 }, ...stressPins];
      if (/FROM trends_cache/i.test(q)) {
        return fatTags.slice(0, 1940).map((t, i) => ({
          filter_key: t.toLowerCase().replace(/\s+/g, '-'),
          payload: {
            mapped: true, interest_id: String(900000 + i), search_volume: 1000 + i * 25,
            seo_breadcrumbs: breadcrumbDepth > 4
              ? Array.from({ length: breadcrumbDepth }, (_, d) => `Ultra Deep Taxonomy Segment Level ${d} Vertical ${(i + d) % 15}`)
              : [`Mega Root Category ${i % 15}`, `Sub Vertical Department ${i % 8}`, `Deep Micro Segment ${i % 5}`, t]
          },
          updated_at: '2026-12-10T00:00:00Z'
        }));
      }
      return [];
    });
    const campStress = await getCampaignTaxonomyIntelligence(stressSql, 55, { workspaceId: 1, surface: 'all', refresh: true });
    const kwStress = await getKeywordTaxonomyIntelligence(stressSql, 88, { workspaceId: 1, surface: 'all', refresh: true });
    assert.ok(campStress.tabs.pairs_triplets.pairs_total >= 40 && campStress.tabs.pairs_triplets.triplets_total >= 40 && campStress.tabs.unmapped_emerging.total >= 40, 'Dense stress fixture must populate >=40 pairs, >=40 triplets & >=40 unmapped');
    assert.ok(Buffer.byteLength(JSON.stringify(campStress), 'utf8') < 128000, 'Dense 4-level Campaign wire payload must stay < 128,000 B');
    assert.ok(Buffer.byteLength(JSON.stringify(kwStress), 'utf8') < 128000, 'Dense 4-level Keyword wire payload must stay < 128,000 B');
    breadcrumbDepth = 12;
    const campDeep = await getCampaignTaxonomyIntelligence(stressSql, 55, { workspaceId: 1, surface: 'all', tab: 'pairs', tabLimit: 40, refresh: true });
    const kwDeep = await getKeywordTaxonomyIntelligence(stressSql, 88, { workspaceId: 1, surface: 'all', tab: 'top', tabLimit: 40, refresh: true });
    assert.ok(Buffer.byteLength(JSON.stringify(campDeep), 'utf8') < 128000, 'Extreme 12-level Campaign wire payload (tabLimit=40) must stay < 128,000 B');
    assert.ok(Buffer.byteLength(JSON.stringify(kwDeep), 'utf8') < 128000, 'Extreme 12-level Keyword wire payload (tabLimit=40) must stay < 128,000 B');
    assert.equal(campDeep.tabs.pairs_triplets.pairs.length, 40, 'Active tab rows must remain preserved under 12-level budget lock');
    breadcrumbDepth = 4;

    // Cross-pillar HTTP seam lock: folders-subroutes -> campaign-taxonomy-service forwards tab_page/tab_limit/tab_sort/pairs_mode & prevents cross-tab bleed
    const seamApp = makeTestApp({ sql: stressSql });
    try {
      const tripRes = await seamApp.inject({ method: 'GET', url: '/api/folders/55/taxonomy?surface=all&tab=pairs&pairs_mode=triplets&tab_page=1&tab_limit=2&tab_sort=saves', headers: H(1) });
      assert.equal(tripRes.statusCode, 200);
      const tripJson = tripRes.json();
      assert.equal(tripJson.tabs.pairs_triplets.active_mode, 'triplets', 'Campaign route must forward pairs_mode=triplets');
      assert.equal(tripJson.tabs.pairs_triplets.triplets_limit, 2, 'Campaign route must forward tab_limit=2');
      assert.equal(tripJson.tabs.pagination.triplets.sort, 'saves', 'Campaign route must forward tab_sort=saves');
      const topRes = await seamApp.inject({ method: 'GET', url: '/api/folders/55/taxonomy?surface=all&tab=top&tab_page=2&tab_limit=2&tab_sort=saves', headers: H(1) });
      assert.equal(topRes.statusCode, 200);
      const topJson = topRes.json();
      assert.equal(topJson.tabs.pagination.top_interests.page, 2, 'tab=top must paginate top_interests to page 2');
      assert.equal(topJson.tabs.pagination.pairs.page, 1, 'tab=top must not bleed tab_page into pairs');
    } finally {
      await seamApp.close();
    }
    invalidateKeywordTaxonomyCache(1, 88);
    invalidateFolderCache(55, 1);

    // 2. HTML Byte Budget Lock: net delta <= 0 vs baseline AND strictly < 245 KiB (250,880 B) even with 35 campaigns!
    const campStudioBytes = Buffer.byteLength(renderTaxonomyStudioHtml({ context: 'campaign' }), 'utf8');
    const kwStudioBytes = Buffer.byteLength(renderTaxonomyStudioHtml({ context: 'keyword' }), 'utf8');
    assert.ok(campStudioBytes <= 28480, `Campaign Taxonomy Studio HTML (${campStudioBytes} B) must have net delta <= 0 vs 28,480 B baseline`);
    assert.ok(kwStudioBytes <= 28109, `Keyword Taxonomy Studio HTML (${kwStudioBytes} B) must have net delta <= 0 vs 28,109 B baseline`);
    const kwGlobalHtml = getKeywordsPageHtml('');
    const kwFolderHtml = getKeywordsPageHtml('', '12', { id: 12, name: 'Dinner Q4' });
    const campTaxHtml = getCampaignFoldersPageHtml('12', 'taxonomy', { id: 12, name: 'Dinner Q4' });
    assert.ok(Buffer.byteLength(kwGlobalHtml, 'utf8') <= 228176, 'Global Keyword Studio HTML must have net delta <= 0');
    assert.ok(Buffer.byteLength(kwFolderHtml, 'utf8') <= 244196, 'Campaign Keyword Studio HTML must have net delta <= 0');
    assert.ok(Buffer.byteLength(kwFolderHtml, 'utf8') + 3584 < 250880, 'Campaign Keyword Studio + max 3.5 KiB 35-campaign bootstrap must stay strictly < 245 KiB');

    // 3. UI: ?tab=triplets deep-link + Campaign Include-Related PATCH /api/folders/:id + Alpine template audit
    const campFetches = [];
    const fRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('12', 'taxonomy')", pathname: '/campaigns/12/taxonomy?tab=triplets',
      fetchImpl: async (url, init = {}) => {
        campFetches.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
        return okJson({ success: true, surface: 'all', include_related: true, surface_counts: { all: 5, active_serp: 3, displaced_vault: 1, newborn: 1, related: 0 }, telemetry: {}, category_capsules: [], tabs: { hierarchy_tree: { roots: [] }, top_interests: [], arbitrage_gaps: [], pairs_triplets: { active_mode: 'triplets', pairs: [], triplets: [], pairs_total: 0, triplets_total: 0 }, unmapped_emerging: { terms: [], zero_annotation_pins_count: 0 } } });
      }
    });
    const fv = fRig.appInstance;
    fv.activeFolderId = 12;
    await fv.taxStudioLoad('all');
    assert.deepEqual([fv.taxStudioActiveTab, fv.taxStudioPairsMode], ['pairs', 'triplets'], '?tab=triplets must deep-link to Pairs & Triplets (3-Tag Triplets)');
    assert.equal(campFetches[0].url.includes('include_related='), false, 'Initial load must omit include_related so persisted server preference resolves');
    await fv.taxStudioToggleIncludeRelated();
    const folderPatch = campFetches.find((c) => c.method === 'PATCH' && c.url.includes('/api/folders/12'));
    assert.ok(folderPatch && folderPatch.body.taxonomy_scope_include_related === false && folderPatch.body.metadata?.taxonomy_scope_include_related === false);
    fv.currentRoom = 'crossover';
    fv.openTaxonomyPairsTab();
    assert.deepEqual([fv.currentRoom, fv.taxStudioActiveTab, fv.taxStudioPairsMode], ['taxonomy', 'pairs', 'pairs'], 'Warm openTaxonomyPairsTab must switch cleanly to pairs');
    assertAlpineTemplateBindings({ html: campTaxHtml, appInstance: fv, win: fRig.win, doc: fRig.doc, storage: fRig.storage, extraScopes: [fRig.wsSwitcherApp, fRig.cmdPaletteApp], label: 'phase2-campaign-tax' });

    // 4. Keyword Studio Silent-Fetch Elimination + Global Keyword Include-Related PATCH /api/workspaces/settings + Cache Invalidation
    const kwFetches = [];
    const kRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('keywords').code,
      factoryExpr: 'keywordStudio()', pathname: '/keywords',
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        kwFetches.push({ url: u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
        if (u.includes('/serp-compare')) return okJson({ success: true, keyword: { id: 71, keyword: 'ceramic mug' }, current_pins: [], dropped_out_pins: [], newborn_pins: [] });
        if (u.includes('/taxonomy')) return okJson({ success: true, keyword_id: 71, surface: 'all', include_related: true, surface_counts: { all: 2, active_serp: 2, displaced_vault: 0, newborn: 0, related: 0 }, telemetry: {}, category_capsules: [], tabs: { hierarchy_tree: { roots: [] }, top_interests: [], arbitrage_gaps: [], pairs_triplets: { pairs: [], triplets: [], pairs_total: 0, triplets_total: 0 }, unmapped_emerging: { terms: [], zero_annotation_pins_count: 0 } } });
        return okJson({ success: true });
      }
    });
    const kv = kRig.appInstance;
    await kv.selectKeyword({ id: 71, keyword: 'ceramic mug' }, false);
    assert.equal(kwFetches.some((c) => c.url.includes('/taxonomy')), false, 'Selecting keyword on SERP tab must trigger ZERO silent /taxonomy fetches');
    kv.setStudioTab('intelligence');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(kwFetches.filter((c) => c.url.includes('/api/keywords/71/taxonomy')).length, 1, 'Opening Taxonomy tab must fetch on demand');
    await kv.taxStudioToggleIncludeRelated();
    const wsPatch = kwFetches.find((c) => c.method === 'PATCH' && c.url.includes('/api/workspaces/settings'));
    assert.ok(wsPatch && wsPatch.body.taxonomy_scope_include_related === false, 'Global Keyword Studio must persist Include-Related to workspace settings');
    // Switching to another keyword clears cached taxonomy state & fires 0 silent taxonomy fetches
    const taxCallsBeforeSwitch = kwFetches.filter((c) => c.url.includes('/taxonomy')).length;
    await kv.selectKeyword({ id: 72, keyword: 'stoneware bowl' }, false);
    assert.equal(kv.kwTaxLoadedForKeywordId, null, 'Switching keyword must invalidate client taxonomy state');
    assert.equal(kwFetches.filter((c) => c.url.includes('/taxonomy')).length, taxCallsBeforeSwitch, 'Switching keyword must trigger 0 silent taxonomy fetches');
    assertAlpineTemplateBindings({ html: kwGlobalHtml, appInstance: kv, win: kRig.win, doc: kRig.doc, storage: kRig.storage, extraScopes: [kRig.wsSwitcherApp, kRig.cmdPaletteApp], label: 'phase2-keyword-tax' });
  });
});
