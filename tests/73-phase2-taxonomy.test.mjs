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
import vm from 'node:vm';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { renderTaxonomyStudioHtml } from '../src/ui/shared/taxonomy-studio-view.mjs';
import { getTaxonomyStudioClientMembers } from '../src/ui/shared/taxonomy-studio-client.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { CANONICAL_TAXONOMY_SURFACES } from '../src/modules/keywords/taxonomy-sql-shared.mjs';
import { buildSurfacePinsUnionSql } from '../src/modules/keywords/campaign-taxonomy-surface-sql.mjs';
import { indexAndMineScopedPins } from '../src/modules/keywords/scoped-taxonomy-apriori.mjs';
import { formatScopedTaxonomyPinCard } from '../src/modules/keywords/scoped-taxonomy-sql.mjs';
import { getScopedTaxonomyIntelligence, getScopedTaxonomyPins } from '../src/modules/keywords/scoped-taxonomy-engine.mjs';
import { invalidateFolderCache, invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TWO_WS = [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
const H = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const ZERO_COUNTS = { all_count: 0, active_serp_count: 0, displaced_vault_count: 0, newborn_count: 0, related_count: 0, zero_annotation_pins_count: 0 };
const byteLen = (s) => Buffer.byteLength(s, 'utf8');
const makeFetchRecorder = (log, respond) => async (url, init = {}) => {
  const u = String(url);
  log.push({ url: u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
  return respond(u, init);
};
const assertStudioBindings = (rig, html, label) => assertAlpineTemplateBindings({
  html, appInstance: rig.appInstance, win: rig.win, doc: rig.doc, storage: rig.storage,
  extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label
});

async function withApp(opts, fn) {
  const app = makeTestApp(opts);
  try { return await fn(app); } finally { await app.close(); }
}

function makeTaxMockSql({ folder, kw, targets = () => ({}), counts, pins = [], cacheRows = null, matchingPins = null } = {}) {
  const base = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (folder && /FROM keyword_folders/i.test(q)) return [typeof folder === 'function' ? folder() : folder];
    if (/FROM workspace_settings/i.test(q)) return [{ ...targets() }];
    if (kw && /FROM tracked_keywords tk/i.test(q)) return [kw];
    if (/AS row_kind/i.test(q)) return [{ row_kind: 'counts', ...ZERO_COUNTS, ...counts }, ...pins];
    if (matchingPins && /COUNT\(\*\) OVER\(\)::int AS total_matching/i.test(q)) return matchingPins;
    if (cacheRows && /FROM pinterest_interest_taxonomy/i.test(q)) return typeof cacheRows === 'function' ? cacheRows() : cacheRows;
    return [];
  });
  base.begin = async (fn) => await fn(base);
  return base;
}

const injectGet = (app, url, wid = 1) => app.inject({ method: 'GET', url, headers: H(wid) });
function makeEmptyTaxStub(extra = {}) {
  const tabs = {
    hierarchy_tree: { roots: [] }, top_interests: [], arbitrage_gaps: [],
    pairs_triplets: { pairs: [], triplets: [], pairs_total: 0, triplets_total: 0 },
    unmapped_emerging: { terms: [], zero_annotation_pins_count: 0 },
    ...(extra.tabs || {})
  };
  return { success: true, surface: 'all', include_related: true, surface_counts: { all: 5, active_serp: 3, displaced_vault: 1, newborn: 1, related: 0 }, telemetry: {}, category_capsules: [], ...extra, tabs };
}

function bootTaxStudio({ studio, factoryExpr, pathname, fetchImpl }) {
  return instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset(studio).code, factoryExpr, pathname, fetchImpl
  });
}

describe('73A. 5-Surface Topic Purity, Fail-Closed 400s, SET LOCAL jit=off & 3-Tier Include-Related Precedence', () => {
  it('enforces exact 5 canonical surfaces, rejects retired surfaces & bad booleans with 400, disables JIT per tx, and resolves 3-tier Include-Related', async () => {
    assert.deepEqual(CANONICAL_TAXONOMY_SURFACES, ['all', 'active_serp', 'displaced_vault', 'newborn', 'related']);
    invalidateWorkspaceCaches(1);

    let folderMeta = { taxonomy_scope_include_related: false };
    let wsIncludeRelated = true;
    const sql = makeTaxMockSql({
      folder: () => ({ id: 12, workspace_id: 1, name: 'Pure Camp', metadata: folderMeta }),
      kw: { keyword_id: 71, term: 'ceramic mug', slug: 'ceramic-mug' },
      targets: () => ({ taxonomy_scope_include_related: wsIncludeRelated }),
      counts: { all_count: 1, active_serp_count: 1, displaced_vault_count: 0, newborn_count: 0, related_count: 0, zero_annotation_pins_count: 0 }
    });

    try {
      await withApp({ sql }, async (app) => {
        // Retired surfaces & bad booleans fail closed with HTTP 400 on Campaign & Keyword endpoints
        for (const badSurf of ['organic_serp', 'creators', 'promoted_ads', 'vault', 'serp', 'promoted', 'ads']) {
          for (const path of [`/api/folders/12/taxonomy?surface=${badSurf}`, `/api/keywords/71/taxonomy?surface=${badSurf}`, `/api/keywords/71/taxonomy/pins?surface=${badSurf}`]) {
            assert.equal((await injectGet(app, path)).statusCode, 400);
          }
        }
        for (const badPath of ['/api/keywords/71/taxonomy?include_related=maybe', '/api/keywords/71/taxonomy/pins?include_related=yes', '/api/keywords/71/taxonomy?folder_id=abc']) {
          assert.equal((await injectGet(app, badPath)).statusCode, 400);
        }
        await assert.rejects(() => getScopedTaxonomyIntelligence(sql, { scope: 'campaign', folderId: 12, workspaceId: 1, includeRelated: 'bogus' }), (e) => e.status === 400);

        // 3-tier precedence: folder override -> explicit query -> workspace default -> keyword folder override
        const rFolder = await getScopedTaxonomyIntelligence(sql, { scope: 'campaign', folderId: 12, workspaceId: 1, surface: 'all', refresh: true });
        assert.deepEqual([rFolder.include_related, rFolder.include_related_source], [false, 'campaign_folder']);
        const rExplicit = await getScopedTaxonomyIntelligence(sql, { scope: 'campaign', folderId: 12, workspaceId: 1, surface: 'all', includeRelated: true, refresh: true });
        assert.deepEqual([rExplicit.include_related, rExplicit.include_related_source], [true, 'query']);
        folderMeta = {}; wsIncludeRelated = false;
        const rWs = await getScopedTaxonomyIntelligence(sql, { scope: 'campaign', folderId: 12, workspaceId: 1, surface: 'all', refresh: true });
        assert.deepEqual([rWs.include_related, rWs.include_related_source], [false, 'workspace_default']);
        folderMeta = { taxonomy_scope_include_related: true }; wsIncludeRelated = false;
        const rKwFolder = await injectGet(app, '/api/keywords/71/taxonomy?folder_id=12&refresh=true');
        assert.equal(rKwFolder.statusCode, 200);
        assert.deepEqual([rKwFolder.json().include_related, rKwFolder.json().include_related_source], [true, 'campaign_folder']);

        // SET LOCAL jit = off + 0 Creators/Promoted Ads/Watchlist in Taxonomy pin-universe unions + single-pass scan
        const allSql = sql.calls.map((c) => c.sql).join('\n');
        const rawUnionsSql = sql.calls.filter((c) => /WITH\s+raw_union AS/i.test(c.sql)).map((c) => c.sql.split(/pin_raw AS/i)[0]).join('\n');
        const campUnionSql = buildSurfacePinsUnionSql(sql, { fid: 12, wid: 1, surface: 'all', includeRelated: true }).text;
        assert.match(allSql, /SET LOCAL jit = off/i);
        for (const banned of ['folder_competitor_items', 'competitor_board_pins', 'workspace_creator_tracked_pins', 'workspace_watchlist', 'keyword_serp_promoted_pins', 'ww.notes', "'creators'::text", "'promoted_ads'::text", "'organic_serp'::text"]) {
          assert.equal(campUnionSql.includes(banned), false, `Purged token ${banned} must never appear in campaign taxonomy union`);
        }
        for (const banned of ['keyword_serp_promoted_pins', 'ww.notes', "'creators'::text", "'promoted_ads'::text", "'organic_serp'::text"]) {
          assert.equal(rawUnionsSql.includes(banned), false, `Purged token ${banned} must never appear in taxonomy pin universe union`);
        }
        assert.equal(
          /(?:UNION\s+ALL|SELECT\s+\w+\.pin_id)[\s\S]{0,180}\bFROM\s+(?:folder_competitor_items|competitor_board_pins|workspace_creator_tracked_pins)\b/i.test(rawUnionsSql),
          false,
          'Creator tables must never be unioned as a taxonomy pin surface (only allowed inside WHERE crawled-seed ownership predicate)'
        );
        sql.calls.length = 0;
        await getScopedTaxonomyIntelligence(sql, { scope: 'campaign', folderId: 12, workspaceId: 1, surface: 'active_serp', refresh: true });
        assert.equal(sql.calls.filter((c) => /AS row_kind/i.test(c.sql)).length, 1);
      });
    } finally {
      invalidateWorkspaceCaches(1);
    }
  });
});

describe('73B. Annotated 404/410 Tombstoned Pin Inclusion, Live-Only Velocity & 0-Annotation Isolation', () => {
  it('includes annotated tombstones across non-active surfaces, excludes null velocity from sums/avgs, and preserves historical saves', async () => {
    invalidateFolderCache();
    const triTags = ['Ceramic Mug', 'Stoneware Cup', 'Boho Kitchen'];
    const cacheRow = (slug, interest_id, search_volume, tail) => ({
      slug, mapped: true, interest_id, search_volume, has_explicit_volume: true,
      breadcrumbs: tail ? ['Home', 'Kitchen', tail] : ['Home', 'Kitchen']
    });
    const sql = makeTaxMockSql({
      folder: { id: 22, workspace_id: 1, name: 'Tomb Camp', metadata: {} },
      counts: { all_count: 4, active_serp_count: 2, displaced_vault_count: 1, newborn_count: 1, related_count: 0, zero_annotation_pins_count: 1, tombstoned_annotated_pins_count: 1 },
      pins: [
        { row_kind: 'pin', pin_id: '810000000001', kw_ids: [1, 2], surfaces: ['active_serp'], is_tombstoned: false, rank_position: 1, title: 'Live Mug A', domain: 'clay.example', save_count: 500, daily_save_velocity: 20, visual_annotations: triTags },
        { row_kind: 'pin', pin_id: '810000000002', kw_ids: [1], surfaces: ['active_serp'], is_tombstoned: false, rank_position: 2, title: 'Live Mug Day1', domain: 'pottery.example', save_count: 300, daily_save_velocity: null, is_day1_blocked: true, visual_annotations: triTags },
        { row_kind: 'pin', pin_id: '810000000003', kw_ids: [2], surfaces: ['displaced_vault'], is_tombstoned: true, displaced_rank: 3, title: 'Removed 404 Mug', domain: 'archive.example', save_count: 1000, daily_save_velocity: 999, deleted_status: 'archived_404', deleted_at: '2026-12-01T00:00:00Z', last_scraped_at: '2026-12-02T00:00:00Z', creation_method: 'api', visual_annotations: triTags },
        { row_kind: 'pin', pin_id: '810000000004', kw_ids: [1], surfaces: ['newborn'], is_tombstoned: false, title: 'Unscraped Live Pin', domain: 'fresh.example', save_count: 50, daily_save_velocity: 4, visual_annotations: [] }
      ],
      cacheRows: [
        cacheRow('ceramic-mug', '101', 120000, 'Ceramic Mug'),
        cacheRow('stoneware-cup', '102', 45000, 'Stoneware Cup'),
        cacheRow('ceramic-mug-stoneware-cup', '103', 18500, null),
        cacheRow('boho-kitchen', '104', 85000, 'Boho Kitchen')
      ]
    });

    const intel = await getScopedTaxonomyIntelligence(sql, { scope: 'campaign', folderId: 22, workspaceId: 1, surface: 'all', refresh: true });
    // SQL routes tombstoned SERP pins out of active_serp into displaced_vault & rejects 0-annotation tombstones
    const uniSql = sql.calls.find((c) => /AS row_kind/i.test(c.sql)).sql;
    assert.match(uniSql, /in_active_serp/i);
    assert.match(uniSql, /in_displaced_vault/i);
    assert.match(uniSql, /NOT cp\.is_tombstoned AND NOT cp\.has_annotations/i);

    const topMug = intel.tabs.top_interests.find((r) => r.slug === 'ceramic-mug');
    assert.deepEqual([topMug.pin_count, topMug.tombstoned_count, topMug.daily_save_velocity], [3, 1, 20]);

    // 2-Tag Pair: live-only velocity (sum=20, avg=20), preserved saves=1800 avg=600, direct anchor vol=18500
    const pair = intel.tabs.pairs_triplets.pairs.find((p) => p.slugs.includes('ceramic-mug') && p.slugs.includes('stoneware-cup'));
    assert.ok(pair);
    assert.deepEqual([pair.pin_count, pair.tombstoned_count, pair.daily_save_velocity, pair.velocity_avg, pair.total_saves, pair.avg_saves, pair.domain_count, pair.kw_count, pair.anchor_volume, pair.anchor_volume_source], [3, 1, 20, 20, 1800, 600, 3, 2, 18500, 'direct']);

    // 3-Tag Triplet: Honest constituent peak-tag fallback (120000 from Ceramic Mug, NEVER summed)
    const triplet = intel.tabs.pairs_triplets.triplets[0];
    assert.ok(triplet && triplet.slugs.length === 3);
    assert.deepEqual([triplet.pin_count, triplet.tombstoned_count, triplet.daily_save_velocity, triplet.velocity_avg, triplet.total_saves, triplet.anchor_volume, triplet.anchor_volume_source, triplet.anchor_volume_label], [3, 1, 20, 20, 1800, 120000, 'constituent', 'Ceramic Mug']);

    const zPins = await getScopedTaxonomyPins(sql, { scope: 'campaign', folderId: 22, workspaceId: 1, surface: 'all', mode: 'zero_annotations' });
    assert.deepEqual(zPins.pins.map((p) => p.pin_id), ['810000000004']);
    invalidateFolderCache();
  });
});

describe('73C. 9-Tag Apriori Mining, Lexical Dedup & Cold/Warm Latency Budgets (< 35ms / < 15ms / < 10ms scaled)', () => {
  it('mines up to 9 canonical tags per pin, suppresses lexical subsets, and hits latency targets', async () => {
    const specialTags = { 0: 'Dinner', 1: 'Easy Dinner', 2: 'Easy Chicken Dinner', 7: 'Copper Skillet', 8: 'Cast Iron' };
    const deepAnns = Array.from({ length: 15 }, (_, idx) => specialTags[idx] ?? `Unique Filler ${idx}`);
    const deepPins = [
      { pin_id: '101', save_count: 100, daily_save_velocity: 10, domain: 'a.com', kw_ids: [1], visual_annotations: deepAnns },
      { pin_id: '102', save_count: 200, daily_save_velocity: 14, domain: 'b.com', kw_ids: [1, 2], visual_annotations: deepAnns }
    ];
    const deepMined = indexAndMineScopedPins(deepPins, { totalScopedPins: 2, includeKwCount: true });
    assert.equal(deepMined.singleTags.length, 9);
    assert.ok(deepMined.rawPairs.some((p) => p.slugs.includes('copper-skillet') && p.slugs.includes('cast-iron')));
    assert.equal(deepMined.rawPairs.some((p) => p.slugs.includes('dinner') && p.slugs.includes('easy-dinner')), false);
    assert.equal(deepMined.rawPairs.some((p) => p.slugs.includes('easy-dinner') && p.slugs.includes('easy-chicken-dinner')), false);

    // Honest Anchor Volume: 'none' when neither direct nor constituents are mapped (verified via getScopedTaxonomyIntelligence)
    const noVolSql = makeTaxMockSql({
      folder: { id: 29, workspace_id: 1, name: 'NoVol', metadata: {} },
      counts: { all_count: 2, active_serp_count: 2 },
      pins: [
        { row_kind: 'pin', pin_id: '810000000091', surfaces: ['active_serp'], is_tombstoned: false, save_count: 100, daily_save_velocity: 10, domain: 'a.com', kw_ids: [1], visual_annotations: ['Copper Skillet', 'Cast Iron'] },
        { row_kind: 'pin', pin_id: '810000000092', surfaces: ['active_serp'], is_tombstoned: false, save_count: 200, daily_save_velocity: 14, domain: 'b.com', kw_ids: [1, 2], visual_annotations: ['Copper Skillet', 'Cast Iron'] }
      ]
    });
    const noVolRes = await getScopedTaxonomyIntelligence(noVolSql, { scope: 'campaign', folderId: 29, workspaceId: 1, surface: 'all', refresh: true });
    const noVolPair = noVolRes.tabs.pairs_triplets.pairs.find((p) => p.slugs.includes('copper-skillet') && p.slugs.includes('cast-iron'));
    assert.deepEqual([noVolPair.anchor_volume ?? null, noVolPair.anchor_volume_source ?? 'none'], [null, 'none']);

    // 2. Latency targets (monotonic CPU-scaled): 1,000-pin (< 35ms), 120-pin (< 15ms), warm slice (< 10ms, 0 DB queries)
    const makePins = (numPins, avgTags, vocabSize) => {
      const vocab = Array.from({ length: vocabSize }, (_, i) => `interest${i} style${i % 50}`);
      let seed = 987654321;
      const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
      return Array.from({ length: numPins }, (_, p) => ({
        pin_id: String(700000000000 + p), title: `Pin ${p}`, domain: `d${p % 30}.com`,
        kw_ids: [1 + (p % 10)], save_count: 100 + p, daily_save_velocity: p % 5 === 0 ? null : (p % 30) + 1, is_tombstoned: p % 20 === 0,
        visual_annotations: Array.from({ length: p % 10 === 0 ? 100 : avgTags }, () => ({
          name: vocab[(rand() < 0.35 ? Math.floor(Math.pow(rand(), 2.5) * 160) : ((p % 12) * Math.floor(vocabSize / 15) + Math.floor(Math.pow(rand(), 1.8) * 240))) % vocabSize]
        }))
      }));
    };
    const bestOf5 = async (fn, beforeEach = null) => {
      let best = Infinity; let last;
      for (let i = 0; i < 5; i++) { if (beforeEach) beforeEach(); const t0 = performance.now(); last = await fn(); best = Math.min(best, performance.now() - t0); }
      return { bestMs: best, result: last };
    };
    const cpuWork = () => {
      const m = new Map(); let acc = 0;
      for (let i = 0; i < 25000; i++) { const k = `k_${i & 1023}`; const v = (m.get(k) || 0) + 1; m.set(k, v); acc = (acc + v) | 0; }
      return acc;
    };
    cpuWork(); cpuWork();
    const [camp1000, kw120] = [makePins(1000, 30, 1200), makePins(120, 35, 450)];
    for (let w = 0; w < 3; w++) indexAndMineScopedPins(camp1000, { totalScopedPins: 1000, includeKwCount: true });
    for (let w = 0; w < 2; w++) indexAndMineScopedPins(kw120, { totalScopedPins: 120, includeKwCount: false });
    const { bestMs: jsBaseMs } = await bestOf5(cpuWork);
    const jsScale = Math.min(4.0, Math.max(1.0, jsBaseMs / 3.0));
    const [campCeilingMs, kwCeilingMs, warmCeilingMs] = [35 * jsScale, 15 * jsScale, 10 * jsScale];

    const { bestMs: campMs, result: rCamp } = await bestOf5(() => indexAndMineScopedPins(camp1000, { totalScopedPins: 1000, includeKwCount: true }), invalidateFolderCache);
    const { bestMs: kwMs, result: rKw } = await bestOf5(() => indexAndMineScopedPins(kw120, { totalScopedPins: 120, includeKwCount: false }), invalidateFolderCache);
    assert.ok(rCamp.rawPairs.length > 0 && rCamp.rawTriplets.length > 0 && rKw.rawPairs.length > 0);
    assert.ok(campMs < campCeilingMs, `1,000-pin Apriori mine took ${campMs.toFixed(1)}ms (ceiling < ${campCeilingMs.toFixed(1)}ms, scale=${jsScale.toFixed(2)}x)`);
    assert.ok(kwMs < kwCeilingMs, `120-pin Apriori mine took ${kwMs.toFixed(1)}ms (ceiling < ${kwCeilingMs.toFixed(1)}ms, scale=${jsScale.toFixed(2)}x)`);

    // Warm server-cached slicing (best-of-5 < 10*jsScale ms, 0 extra DB queries, deterministic payload parity)
    invalidateFolderCache();
    let uniCalls = 0;
    const warmSql = makeTaxMockSql({
      folder: { id: 33, workspace_id: 1, name: 'Warm', metadata: {} },
      counts: { all_count: 120, active_serp_count: 120 },
      pins: kw120.map((p) => ({ row_kind: 'pin', ...p, surfaces: ['active_serp'] }))
    });
    const origWarmBegin = warmSql.begin;
    warmSql.begin = async (fn) => { uniCalls += 1; return origWarmBegin(fn); };
    await getScopedTaxonomyIntelligence(warmSql, { scope: 'campaign', folderId: 33, workspaceId: 1, surface: 'all', refresh: true });
    const warmOpts = { scope: 'campaign', folderId: 33, workspaceId: 1, surface: 'all', tab: 'pairs', pairsMode: 'triplets', tabSort: 'lift', tabPage: 1, tabLimit: 40, q: 'interest' };
    let warmRef = null;
    for (let w = 0; w < 3; w++) warmRef = await getScopedTaxonomyIntelligence(warmSql, warmOpts);
    const warmRefJson = JSON.stringify(warmRef);
    const { bestMs: warmMs, result: warmSlice } = await bestOf5(async () => {
      const s = await getScopedTaxonomyIntelligence(warmSql, warmOpts);
      assert.equal(JSON.stringify(s), warmRefJson);
      return s;
    });
    assert.deepEqual([uniCalls, warmSlice.tabs.pairs_triplets.active_mode], [1, 'triplets']);
    assert.ok(warmMs < warmCeilingMs, `Warm cached slice took ${warmMs.toFixed(2)}ms (ceiling < ${warmCeilingMs.toFixed(2)}ms, scale=${jsScale.toFixed(2)}x)`);
    invalidateFolderCache();
  });
});

describe('73D. 1:1 Pin Inspector Parity (Warm & Cold Fallback), 9-Tag Cap, Creation Method & Removed · 404', () => {
  it('matches clicked single-term, pair & triplet counts 1:1 and enforces 9-tag cap', async () => {
    invalidateFolderCache();
    const fifteenTags = Array.from({ length: 15 }, (_, i) => `Artisan Tag ${i + 1}`);
    const pinsData = [
      { row_kind: 'pin', pin_id: '920000000001', surfaces: ['active_serp'], is_tombstoned: false, rank_position: 1, title: 'Live Pin 9 Tags', domain: 'studio.example', save_count: 420, daily_save_velocity: 15, creation_method: 'api', last_scraped_at: '2026-12-10T08:00:00Z', visual_annotations: fifteenTags },
      { row_kind: 'pin', pin_id: '920000000002', surfaces: ['displaced_vault'], is_tombstoned: true, displaced_rank: 5, title: 'Removed Pin', domain: 'old.example', save_count: 910, daily_save_velocity: null, deleted_status: 'archived_404', deleted_at: '2026-12-09T00:00:00Z', last_scraped_at: '2026-12-09T12:00:00Z', creation_method: 'web', visual_annotations: ['Artisan Tag 1', 'Artisan Tag 2', 'Artisan Tag 3'] }
    ];
    const sql = makeTaxMockSql({
      folder: { id: 44, workspace_id: 1, name: 'Parity Camp', metadata: {} },
      counts: { all_count: 2, active_serp_count: 1, displaced_vault_count: 1 },
      pins: pinsData, matchingPins: pinsData.map((p) => ({ ...p, total_matching: 2 }))
    });
    const intel = await getScopedTaxonomyIntelligence(sql, { scope: 'campaign', folderId: 44, workspaceId: 1, surface: 'all', refresh: true });
    const termRow = intel.tabs.top_interests.find((r) => r.slug === 'artisan-tag-1');
    const pairRow = intel.tabs.pairs_triplets.pairs.find((r) => r.slugs.includes('artisan-tag-1') && r.slugs.includes('artisan-tag-2'));
    const tripletRow = intel.tabs.pairs_triplets.triplets.find((r) => r.slugs.includes('artisan-tag-1') && r.slugs.includes('artisan-tag-2') && r.slugs.includes('artisan-tag-3'));
    assert.deepEqual([termRow.pin_count, pairRow.pin_count, tripletRow.pin_count], [2, 2, 2]);

    // Warm cache Pin Inspector: 1:1 count parity with 0 SQL queries
    const callsBeforeWarmPins = sql.calls.length;
    const [termPins, pairPins, tripPins] = await Promise.all([
      getScopedTaxonomyPins(sql, { scope: 'campaign', folderId: 44, workspaceId: 1, surface: 'all', tags: ['artisan-tag-1'], mode: 'all' }),
      getScopedTaxonomyPins(sql, { scope: 'campaign', folderId: 44, workspaceId: 1, surface: 'all', tags: pairRow.slugs, mode: 'all' }),
      getScopedTaxonomyPins(sql, { scope: 'campaign', folderId: 44, workspaceId: 1, surface: 'all', tags: tripletRow.slugs, mode: 'all' })
    ]);
    assert.deepEqual([termPins.total, pairPins.total, tripPins.total], [2, 2, 2]);
    assert.equal(sql.calls.slice(callsBeforeWarmPins).filter((c) => /COUNT\(\*\) OVER/.test(c.sql)).length, 0);

    // Pin Card assertions: 9 canonical tags, Creation Method, Removed · 404, Last Synced
    const liveCard = tripPins.pins.find((p) => p.pin_id === '920000000001');
    const tombCard = tripPins.pins.find((p) => p.pin_id === '920000000002');
    assert.deepEqual([liveCard.visual_annotations.length, liveCard.creation_method, liveCard.is_tombstoned, liveCard.last_synced_at], [9, 'api', false, '2026-12-10T08:00:00.000Z']);
    assert.deepEqual([tombCard.is_tombstoned, tombCard.deleted_status, tombCard.daily_save_velocity, tombCard.creation_method, tombCard.last_synced_at], [true, 'archived_404', null, 'web', '2026-12-09T12:00:00.000Z']);

    // Cold-cache fallback uses normalized slug SQL + direct formatter enforces 9 tags + Keyword cold parity
    invalidateFolderCache(44, 1);
    const coldPins = await getScopedTaxonomyPins(sql, { scope: 'campaign', folderId: 44, workspaceId: 1, surface: 'all', tags: ['artisan-tag-1', 'artisan-tag-2'], mode: 'all' });
    assert.equal(coldPins.total, 2);
    const coldSql = sql.calls.filter((c) => /COUNT\(\*\) OVER/.test(c.sql)).pop().sql;
    assert.equal(coldSql.includes('pae_extract_annotation_tags'), false);
    assert.match(coldSql, /ANY\(\$\d+::text\[\]\)/i);
    const formatted = formatScopedTaxonomyPinCard({ pin_id: '999', visual_annotations: fifteenTags.map((t) => ({ name: t })), creation_method: 'mobile', last_scraped_at: '2026-12-11T00:00:00Z' });
    assert.deepEqual([formatted.visual_annotations.length, formatted.creation_method], [9, 'mobile']);

    invalidateWorkspaceCaches(1);
    const kwPinSql = makeTaxMockSql({ kw: { keyword_id: 77, term: 'artisan', slug: 'artisan' }, matchingPins: pinsData.map((p) => ({ ...p, total_matching: 2 })) });
    const kwPins = await getScopedTaxonomyPins(kwPinSql, { scope: 'keyword', keywordId: 77, workspaceId: 1, surface: 'all', tags: ['artisan-tag-1', 'artisan-tag-2'], mode: 'all' });
    assert.deepEqual([kwPins.total, kwPins.pins.length], [2, 2]);
    invalidateWorkspaceCaches(1);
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
      visual_annotations: p < 2
        ? fatTags.slice(0, 9)
        : (p < 4
          ? fatTags.slice(9, 18)
          : (p < 10
            ? fatTags.slice(1940 + (p - 4) * 9, 1940 + (p - 3) * 9)
            : fatTags.slice(18 + (p - 10) * 9, 18 + (p - 9) * 9)))
    }));
    let breadcrumbDepth = 4;
    const stressSql = makeTaxMockSql({
      folder: { id: 55, workspace_id: 1, name: 'Stress Camp', metadata: {} },
      kw: { keyword_id: 88, term: 'stress niche', slug: 'stress-niche' },
      counts: { all_count: 25, active_serp_count: 25, displaced_vault_count: 0, newborn_count: 0, related_count: 0, zero_annotation_pins_count: 0 },
      pins: stressPins,
      cacheRows: () => fatTags.slice(0, 1940).map((t, i) => ({
        slug: t.toLowerCase().replace(/\s+/g, '-'),
        mapped: true, interest_id: String(900000 + i), search_volume: 1000 + i * 25, has_explicit_volume: true,
        breadcrumbs: breadcrumbDepth > 4
          ? Array.from({ length: breadcrumbDepth }, (_, d) => `Ultra Deep Taxonomy Segment Level ${d} Vertical ${(i + d) % 15}`)
          : [`Mega Root Category ${i % 15}`, `Sub Vertical Department ${i % 8}`, `Deep Micro Segment ${i % 5}`, t],
        updated_at: '2026-12-10T00:00:00Z'
      }))
    });
    const campStress = await getScopedTaxonomyIntelligence(stressSql, { scope: 'campaign', folderId: 55, workspaceId: 1, surface: 'all', refresh: true });
    const kwStress = await getScopedTaxonomyIntelligence(stressSql, { scope: 'keyword', keywordId: 88, workspaceId: 1, surface: 'all', refresh: true });
    assert.ok(campStress.tabs.pairs_triplets.pairs_total >= 40 && campStress.tabs.pairs_triplets.triplets_total >= 40 && (campStress.telemetry.unmapped_count + campStress.telemetry.pending_count) >= 40);
    assert.equal(campStress.tabs.unmapped_emerging, undefined);
    assert.equal(campStress.tabs.arbitrage_gaps, undefined);
    assert.equal(campStress.explorer, undefined);
    assert.equal(campStress.category_trees, undefined);
    breadcrumbDepth = 12;
    const campDeep = await getScopedTaxonomyIntelligence(stressSql, { scope: 'campaign', folderId: 55, workspaceId: 1, surface: 'all', tab: 'pairs', tabLimit: 40, refresh: true });
    const kwDeep = await getScopedTaxonomyIntelligence(stressSql, { scope: 'keyword', keywordId: 88, workspaceId: 1, surface: 'all', tab: 'top', tabLimit: 40, refresh: true });
    for (const obj of [campStress, kwStress, campDeep, kwDeep]) {
      assert.ok(Buffer.byteLength(JSON.stringify(obj), 'utf8') < 65 * 1024, 'Wire payload must stay strictly < 65 KiB');
    }
    assert.equal(campDeep.tabs.pairs_triplets.pairs.length, 40);
    breadcrumbDepth = 4;

    // Cross-pillar HTTP seam lock: folders-subroutes -> scoped-taxonomy-engine forwards pagination & prevents cross-tab bleed
    await withApp({ sql: stressSql }, async (seamApp) => {
      const tripRes = await injectGet(seamApp, '/api/folders/55/taxonomy?surface=all&tab=pairs&pairs_mode=triplets&tab_page=1&tab_limit=2&tab_sort=saves');
      assert.equal(tripRes.statusCode, 200);
      const tj = tripRes.json();
      assert.deepEqual([tj.tabs.pairs_triplets.active_mode, tj.tabs.pairs_triplets.triplets_limit, tj.tabs.pagination.triplets.sort], ['triplets', 2, 'saves']);
      const topRes = await injectGet(seamApp, '/api/folders/55/taxonomy?surface=all&tab=top&tab_page=2&tab_limit=2&tab_sort=saves');
      assert.equal(topRes.statusCode, 200);
      assert.deepEqual([topRes.json().tabs.pagination.top_interests.page, topRes.json().tabs.pagination.pairs.page, topRes.json().tabs.pagination.arbitrage_gaps, topRes.json().tabs.pagination.unmapped_emerging], [2, 1, undefined, undefined]);
    });
    invalidateWorkspaceCaches(1);
    invalidateFolderCache(55, 1);

    // 2. HTML Byte Budget Lock: net delta <= 0 vs baseline AND strictly < 245 KiB even with 35 campaigns
    assert.ok(byteLen(renderTaxonomyStudioHtml({ context: 'campaign' })) <= 28480);
    assert.ok(byteLen(renderTaxonomyStudioHtml({ context: 'keyword' })) <= 28109);
    const kwGlobalHtml = getKeywordsPageHtml('');
    const kwFolderHtml = getKeywordsPageHtml('', '12', { id: 12, name: 'Dinner Q4' });
    const campTaxHtml = getCampaignFoldersPageHtml('12', 'taxonomy', { id: 12, name: 'Dinner Q4' });
    assert.ok(byteLen(kwGlobalHtml) <= 228176 && byteLen(kwFolderHtml) <= 244196 && byteLen(kwFolderHtml) + 3584 < 250880);

    // 3. UI: ?tab=triplets deep-link + Campaign Include-Related PATCH /api/folders/:id + Alpine template audit
    const campFetches = [];
    const fRig = bootTaxStudio({
      studio: 'folders', factoryExpr: "foldersApp('12', 'taxonomy')", pathname: '/campaigns/12/taxonomy?tab=triplets',
      fetchImpl: makeFetchRecorder(campFetches, () => okJson(makeEmptyTaxStub({ tabs: { pairs_triplets: { active_mode: 'triplets', pairs: [], triplets: [], pairs_total: 0, triplets_total: 0 } } })))
    });
    const fv = fRig.appInstance;
    fv.activeFolderId = 12;
    await fv.taxStudioLoad('all');
    assert.deepEqual([fv.taxStudioActiveTab, fv.taxStudioPairsMode, campFetches[0].url.includes('include_related=')], ['pairs', 'triplets', false]);
    await fv.taxStudioToggleIncludeRelated();
    const folderPatch = campFetches.find((c) => c.method === 'PATCH' && c.url.includes('/api/folders/12'));
    assert.ok(folderPatch && folderPatch.body.taxonomy_scope_include_related === false && folderPatch.body.metadata?.taxonomy_scope_include_related === false);
    fRig.doc.getElementById = (id) => (id === 'pins-table-section' ? {} : null);
    fv.currentRoom = 'crossover';
    fv.switchRoom('taxonomy');
    assert.equal(fv.openTaxonomyPairsTab, undefined);
    assert.deepEqual([fv.currentRoom, fv.taxStudioActiveTab, fv.taxStudioPairsMode, ...fv.taxStudioTabs.map((t) => t.key)], ['taxonomy', 'pairs', 'triplets', 'pairs', 'top', 'tree']);
    const defaultRig = bootTaxStudio({ studio: 'folders', factoryExpr: "foldersApp('12', 'taxonomy')", pathname: '/campaigns/12/taxonomy' });
    assert.deepEqual([defaultRig.appInstance.taxStudioActiveTab, defaultRig.appInstance.taxStudioPairsMode], ['pairs', 'pairs']);
    assertStudioBindings(fRig, campTaxHtml, 'phase2-campaign-tax');

    // 4. Keyword Studio Silent-Fetch Elimination + Global Keyword Include-Related PATCH + Cache Invalidation
    const kwFetches = [];
    const kRig = bootTaxStudio({
      studio: 'keywords', factoryExpr: 'keywordStudio()', pathname: '/keywords',
      fetchImpl: makeFetchRecorder(kwFetches, (u) => {
        if (u.includes('/serp-compare')) return okJson({ success: true, keyword: { id: 71, keyword: 'ceramic mug' }, current_pins: [], dropped_out_pins: [], newborn_pins: [] });
        if (u.includes('/taxonomy')) return okJson(makeEmptyTaxStub({ keyword_id: 71, surface_counts: { all: 2, active_serp: 2, displaced_vault: 0, newborn: 0, related: 0 } }));
        return okJson({ success: true });
      })
    });
    const kv = kRig.appInstance;
    await kv.selectKeyword({ id: 71, keyword: 'ceramic mug' }, false);
    assert.equal(kwFetches.some((c) => c.url.includes('/taxonomy')), false);
    kv.setStudioTab('intelligence');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(kwFetches.filter((c) => c.url.includes('/api/keywords/71/taxonomy')).length, 1);
    await kv.taxStudioToggleIncludeRelated();
    const wsPatch = kwFetches.find((c) => c.method === 'PATCH' && c.url.includes('/api/workspaces/settings'));
    assert.ok(wsPatch && wsPatch.body.taxonomy_scope_include_related === false);
    const taxCallsBeforeSwitch = kwFetches.filter((c) => c.url.includes('/taxonomy')).length;
    await kv.selectKeyword({ id: 72, keyword: 'stoneware bowl' }, false);
    assert.deepEqual([kv.kwTaxLoadedForKeywordId, kwFetches.filter((c) => c.url.includes('/taxonomy')).length], [null, taxCallsBeforeSwitch]);
    assertStudioBindings(kRig, kwGlobalHtml, 'phase2-keyword-tax');

    // 5. Bare-VM safety without window / this.formatNumber
    const bareCtx = vm.runInNewContext(`({ ${getTaxonomyStudioClientMembers({ context: 'keyword' })} })`, {});
    assert.equal(bareCtx.taxStudioNodeCovText({ term_count: 1200, mapped_count: 1199, coverage_pct: 100 }), '99.9% cov · 1,200 terms');
    assert.equal(bareCtx.taxStudioFormatPairMeta({ domain_count: 1200 }), '1,200 domains');
    assert.deepEqual([bareCtx.taxStudioHeaderModeText(), bareCtx.taxStudioSurfaceCntText('all'), bareCtx.taxStudioCapCntText({ pin_count: 1500, share_pct: 50 }), bareCtx.taxStudioPagerText(), bareCtx.taxStudioFormatAvgSaves(2500)], ['Fleet', '0', '1,500 · 50%', 'Page 1 / 1 · 0 rows', 'avg 2,500']);
  });
});
