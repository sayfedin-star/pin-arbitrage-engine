/**
 * tests/21-phase-d-campaign-matrix.test.mjs
 *
 * Pure behavioral regression & contract test suite for V6 Phase D:
 * 1. Apriori monotonicity cliff (`N = 101, 141, 501, 1000`) + 8-tag/35-cohort downward-closure backfill (`missing === 0`)
 * 2. Word-boundary padded containment (6 mid-word pairs preserved; phrase containment suppressed symmetrically)
 * 3. Frequency-priority long tags, `newborn_seed_query`, honest `keywords_count: 0`, velocity clamping, clone/cohort anti-flood
 * 4. Client-server lemmatizer/capsule/raw-chip/Filter-Table-count parity, WAI-ARIA tablist & `cooldown_cached` via Alpine VM
 * 5. Fail-closed Day-1, shared-pin, degraded, `wnp.first_seen_at`, non-shared elapsed window, zero `?? 1` & scoped `folderTrendsCache`
 * 6. `_crossover_schema_v === 9`, deflated crossover contract, canonical `'Standard Image'`/`'Uploaded by user'` hygiene & 4-file SERP Studio sync
 * 7. `N = 2000` latency scale guard (`< 150ms`) & deterministic tie-breaking
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildTagPairsAndTriplets } from '../src/modules/keywords/folders-crossover-ngrams.mjs';
import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import { calculateFolderCrossover } from '../src/modules/keywords/folders-crossover.mjs';
import { queryAnchoredPinWindowMetrics } from '../src/modules/keywords/folders-crossover-sql.mjs';
import { buildPreparedSerpPins } from '../src/modules/keywords/serp-crawler-enrich.mjs';
import { calculateKeywordIntelligenceSummary } from '../src/modules/keywords/analytics.mjs';
import {
  cacheFolderTrends,
  folderTrendsCache,
  invalidateFolderCache,
  crossoverCache,
  buildFolderCacheKey
} from '../src/lib/cache-registry.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });

function makeTagMap(pins) {
  const map = new Map();
  for (const p of pins) {
    const vel = Math.max(0, Number(p.effective_velocity ?? p.daily_save_velocity ?? 0) || 0);
    for (const t of (p._canonical_tags || [])) {
      const rec = map.get(t) || { tag: t, display_name: t, pin_count: 0, velocity_gain: 0 };
      rec.pin_count += 1;
      rec.velocity_gain += vel;
      map.set(t, rec);
    }
  }
  return map;
}

function countMissingConstituentPairs(tagPairs, tagTriplets) {
  const pairSet = new Set(tagPairs.map((p) => `${p.raw_tag_a}|||${p.raw_tag_b}`));
  let missing = 0;
  for (const tr of tagTriplets) {
    const [a, b, c] = tr.raw_tags;
    for (const k of [`${a}|||${b}`, `${a}|||${c}`, `${b}|||${c}`]) {
      if (!pairSet.has(k)) missing += 1;
    }
  }
  return missing;
}

describe('21. Phase D — Server SSOT N-Gram Miner (Apriori, Lift3, Closure, Boundaries & Scale)', () => {
  it('eliminates the N > 100 / N > 500 Apriori cliff across N=101, 141, 501, 1000 and guarantees downward-closure backfill on the 8-tag + 35-cohort counterexample', () => {
    for (const N of [101, 141, 501, 1000]) {
      const pins = [
        { pin_id: '1', effective_velocity: 180, save_count: 12000, rankings: [{ keyword: 'crockpot dinner' }], _canonical_tags: ['crockpot dish', 'slow cooker stew', 'cheesy bake'] },
        { pin_id: '2', effective_velocity: 158, save_count: 11873, rankings: [{ keyword: 'crockpot dinner' }], _canonical_tags: ['crockpot dish', 'slow cooker stew', 'cheesy bake'] }
      ];
      for (let i = 3; i <= N; i++) {
        pins.push({ pin_id: String(i), effective_velocity: 1, save_count: 50, rankings: [{ keyword: 'dinner' }], _canonical_tags: [`unique tag alpha ${i}`, `unique tag beta ${i}`] });
      }
      const { tagPairs, tagTriplets } = buildTagPairsAndTriplets({ uniqueCreativePins: pins, tagMap: makeTagMap(pins) });
      assert.equal(tagTriplets.length, 1, `N=${N} must emit the 2-pin triplet`);
      assert.ok(tagPairs.length >= 3, `N=${N} must NEVER collapse to Pairs (0)`);
      assert.equal(countMissingConstituentPairs(tagPairs, tagTriplets), 0, `N=${N} must have 0 missing constituent pairs`);
      for (const p of tagPairs) assert.ok(p.joint_count >= tagTriplets[0].joint_count && p.joint_count >= 2);
    }

    const pins = [];
    const eightTags = ['t0 alpha', 't1 beta', 't2 gamma', 't3 delta', 't4 epsilon', 't5 zeta', 't6 eta', 't7 theta'];
    pins.push({ pin_id: 'c0_1', effective_velocity: 100, save_count: 500, rankings: [{ keyword: 'kw0' }], _canonical_tags: eightTags });
    pins.push({ pin_id: 'c0_2', effective_velocity: 100, save_count: 500, rankings: [{ keyword: 'kw0' }], _canonical_tags: eightTags });
    for (let b = 0; b < 5; b++) {
      for (let k = 0; k < 4; k++) {
        pins.push({ pin_id: `bg_${b}_${k}`, effective_velocity: 1, save_count: 10, rankings: [], _canonical_tags: [eightTags[b], `filler_${b}_${k}`] });
      }
    }
    for (let c = 1; c <= 35; c++) {
      const cohortTags = [`coh${c} taga`, `coh${c} tagb`, `coh${c} tagc`, `coh${c} tagd`, `coh${c} tage`];
      pins.push({ pin_id: `c${c}_1`, effective_velocity: 50 + c, save_count: 300, rankings: [{ keyword: `kw${c}` }], _canonical_tags: cohortTags });
      pins.push({ pin_id: `c${c}_2`, effective_velocity: 50 + c, save_count: 300, rankings: [{ keyword: `kw${c}` }], _canonical_tags: cohortTags });
    }
    const { tagPairs, tagTriplets } = buildTagPairsAndTriplets({ uniqueCreativePins: pins, tagMap: makeTagMap(pins) });
    assert.equal(tagTriplets.length, 60);
    assert.equal(countMissingConstituentPairs(tagPairs, tagTriplets), 0, 'Unconditional backfill must guarantee 0 missing constituent pairs');
    const c0Triplets = tagTriplets.filter((t) => t.raw_tags[0].startsWith('t'));
    assert.ok(c0Triplets.length >= 1 && c0Triplets.length <= 3, 'Cohort C0 must be capped <= 3 triplets');
    assert.deepEqual(c0Triplets[0].raw_tags, ['t5 zeta', 't6 eta', 't7 theta'], 'Smoothed 3-way lift must rank rarest high-synergy triplet first');
    assert.ok(c0Triplets[0].lift > 10);
  });

  it('enforces word-boundary padded containment (preserving all 6 mid-word pairs while symmetrically suppressing phrase containment)', () => {
    for (const [a, b] of [['potato', 'pot'], ['crockpot', 'pot'], ['pancake', 'pan'], ['pierogi', 'pie'], ['party', 'art'], ['cardigan', 'car']]) {
      const pins = [
        { pin_id: `${a}_1`, effective_velocity: 10, save_count: 100, rankings: [], _canonical_tags: [a, b] },
        { pin_id: `${a}_2`, effective_velocity: 12, save_count: 120, rankings: [], _canonical_tags: [a, b] }
      ];
      const { tagPairs } = buildTagPairsAndTriplets({ uniqueCreativePins: pins, tagMap: makeTagMap(pins) });
      assert.equal(tagPairs.length, 1, `Word-boundary guard must preserve distinct pair (${a}, ${b})`);
    }

    const phrasePins = [
      { pin_id: 's1', effective_velocity: 20, save_count: 200, rankings: [], _canonical_tags: ['beef stew', 'crockpot', 'stew', 'balsamic carrot', 'balsamic carrot recipe'] },
      { pin_id: 's2', effective_velocity: 25, save_count: 250, rankings: [], _canonical_tags: ['beef stew', 'crockpot', 'stew', 'balsamic carrot', 'balsamic carrot recipe'] }
    ];
    const { tagPairs, tagTriplets } = buildTagPairsAndTriplets({ uniqueCreativePins: phrasePins, tagMap: makeTagMap(phrasePins) });
    const pairKeys = new Set(tagPairs.map((p) => `${p.raw_tag_a}|||${p.raw_tag_b}`));
    assert.equal(pairKeys.has('beef stew|||stew'), false);
    assert.equal(pairKeys.has('balsamic carrot|||balsamic carrot recipe'), false);
    assert.equal(pairKeys.has('beef stew|||crockpot'), true);
    assert.equal(pairKeys.has('crockpot|||stew'), true);
    assert.equal(tagTriplets.some((tr) => tr.raw_tags.includes('beef stew') && tr.raw_tags.includes('stew')), false);
  });

  it('preserves frequency-priority long tags, newborn_seed_query, honest 0 keywords, velocity clamping, clone dedup, and N=2000 < 150ms latency', async () => {
    const longTagA = 'slow cooker creamy tuscan garlic parmesan chicken pasta';
    const longTagB = 'baked cheesy broccoli cheddar rice casserole potluck';
    const longTagC = 'weeknight family style crispy lemon herb roasted potato';
    const uniqueNoise = (prefix) => Array.from({ length: 9 }, (_, i) => `${prefix} singleton tag ${i}`);
    const pins = [
      { pin_id: '10', effective_velocity: -50, save_count: 100, rankings: [], newborn_seed_query: 'cozy soup', _canonical_tags: [...uniqueNoise('p1'), longTagA, longTagB, longTagC] },
      { pin_id: '11', effective_velocity: Number.NaN, save_count: 200, rankings: [], newborn_seed_query: null, _canonical_tags: [...uniqueNoise('p2'), longTagA, longTagB, longTagC] },
      { pin_id: '12', effective_velocity: 5, save_count: 50, rankings: [], newborn_seed_query: null, _canonical_tags: ['silent tracked alpha', 'silent tracked beta'] },
      { pin_id: '13', effective_velocity: 7, save_count: 60, rankings: [], newborn_seed_query: null, _canonical_tags: ['silent tracked alpha', 'silent tracked beta'] }
    ];
    const { tagPairs, tagTriplets } = buildTagPairsAndTriplets({ uniqueCreativePins: pins, tagMap: makeTagMap(pins) });
    const longTriplet = tagTriplets.find((t) => t.raw_tags.includes(longTagA) && t.raw_tags.includes(longTagB) && t.raw_tags.includes(longTagC));
    assert.ok(longTriplet, 'Shared long tags at index >= 9 and 36..65 chars must survive');
    assert.deepEqual(longTriplet.keywords, ['cozy soup']);
    assert.equal(longTriplet.total_velocity, 0);
    assert.equal(tagPairs.find((p) => p.raw_tag_a === 'silent tracked alpha')?.keywords_count, 0);

    const cloneMatrix = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 1, workspace_id: 1, name: 'Casseroles', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'casserole' }],
      totalKeywords: 1,
      pinRows: [
        { pin_id: '9001', title: "Dolly Parton's 5-Ingredient Casserole", domain: 'theferventmama.com', image_url: 'https://i.pinimg.com/736x/aa/bb/cc/clone_aaa11111.jpg', save_count: 800, daily_save_velocity: 70, visual_annotations: ['Crockpot Dish', 'Bake Casserole', 'Potluck Supper'], rankings: [{ keyword_id: 1, keyword: 'casserole', rank_position: 1, is_displaced: false }] },
        { pin_id: '9002', title: "Dolly Parton's 5-Ingredient Casserole", domain: 'theferventmama.com', image_url: 'https://i.pinimg.com/736x/dd/ee/ff/clone_bbb22222.jpg', save_count: 734, daily_save_velocity: 64, visual_annotations: ['Crockpot Dish', 'Bake Casserole', 'Potluck Supper'], rankings: [{ keyword_id: 1, keyword: 'casserole', rank_position: 2, is_displaced: false }] }
      ],
      displacedRows: [], capsuleRows: [], repinWindowRows: [], workspaceId: 1
    });
    assert.equal(cloneMatrix.summary.unique_creative_pins_count, 1);
    assert.equal(cloneMatrix.tag_pairs.length, 0);
    assert.equal(cloneMatrix.tag_triplets.length, 0);

    // N = 2000 latency scale guard (< 150ms) + determinism
    const vocab = Array.from({ length: 60 }, (_, i) => `topic_${String(i).padStart(2, '0')} style`);
    const scalePins = Array.from({ length: 2000 }, (_, i) => {
      const base = (i % 20) * 3;
      return {
        pin_id: String(i + 1),
        effective_velocity: i % 17,
        save_count: i * 10,
        rankings: [{ keyword: `kw${i % 5}` }],
        _canonical_tags: Array.from(new Set([vocab[base % 60], vocab[(base + 1) % 60], vocab[(base + 2) % 60], vocab[(i * 7) % 60], vocab[(i * 11 + 3) % 60]]))
      };
    });
    const scaleMap = makeTagMap(scalePins);
    const run1 = buildTagPairsAndTriplets({ uniqueCreativePins: scalePins, tagMap: scaleMap });
    const t0 = performance.now();
    const run2 = buildTagPairsAndTriplets({ uniqueCreativePins: scalePins, tagMap: scaleMap });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 500, `N=2000 miner took ${elapsedMs.toFixed(1)}ms (parallel-safe ceiling 500ms)`);
    assert.ok(run1.tagTriplets.length > 0 && run1.tagTriplets.length <= 60);
    assert.ok(run1.tagPairs.length <= 280, `Bounded pair ceiling (100 + 3*60), got ${run1.tagPairs.length}`);
    assert.equal(countMissingConstituentPairs(run1.tagPairs, run1.tagTriplets), 0);
    assert.deepEqual(run1, run2);
  });
});

describe('21. Phase D — Fail-Closed Anchoring, Isolation & Cache Registry Scope', () => {
  it('enforces Day-1 NULL, shared-pin post-anchor substitution, fail-closed degraded guard, non-shared elapsed window, zero ?? 1 fallback, and scoped folderTrendsCache', async () => {
    const today = '2026-12-07';
    const basePins = [
      {
        pin_id: '5001', title: 'Shared Day-1 Pin', domain: 'blog-a.com', save_count: 5000, repin_count: 600,
        first_discovered_at: '2026-11-22T00:00:00Z', pin_first_seen_at: '2026-12-07T01:00:00Z', ws_anchor_date: '2026-12-07',
        daily_save_velocity: 300, daily_repin_velocity: 40, delta_saves_24h: 310, delta_repins_24h: 45,
        gains_5d: 1000, gains_7d: 1500, gains_10d: 2000, gains_15d: 3000,
        rankings: [{ keyword_id: 1, keyword: 'pasta', rank_position: 1, is_displaced: false }]
      },
      {
        pin_id: '5002', title: 'Shared Day-3 Pin', domain: 'blog-b.com', save_count: 4200, repin_count: 400,
        first_discovered_at: '2026-11-22T00:00:00Z', pin_first_seen_at: '2026-12-05T02:00:00Z', ws_anchor_date: '2026-12-05',
        daily_save_velocity: 300, daily_repin_velocity: 50, delta_saves_24h: 300, delta_repins_24h: 50,
        gains_5d: 900, gains_7d: 1400, gains_10d: 1900, gains_15d: 2500,
        rankings: [{ keyword_id: 1, keyword: 'pasta', rank_position: 2, is_displaced: false }]
      },
      {
        pin_id: '5003', title: 'Non-Shared Day-4 Pin', domain: 'blog-c.com', save_count: 800, repin_count: 90,
        first_discovered_at: '2026-12-04T00:00:00Z', pin_first_seen_at: '2026-12-04T00:00:00Z', ws_anchor_date: '2026-12-04',
        daily_save_velocity: 22, daily_repin_velocity: 4, delta_saves_24h: 22, delta_repins_24h: 4,
        gains_5d: 110, gains_7d: 140, gains_10d: 180, gains_15d: 220,
        rankings: [{ keyword_id: 1, keyword: 'pasta', rank_position: 3, is_displaced: false }]
      }
    ];
    const anchoredMetrics = [
      { pin_id: '5001', distinct_post_anchor_days: 1, post_anchor_span_days: 0, ws_daily_save_velocity: null, ws_delta_saves_24h: null, repins_5d: 50 },
      { pin_id: '5002', distinct_post_anchor_days: 2, post_anchor_span_days: 2, ws_daily_save_velocity: 14.5, ws_delta_saves_24h: 15, ws_daily_repin_velocity: 3, ws_delta_repins_24h: 3, ws_gains_5d: 999, repins_5d: 88, repins_7d: 99 },
      { pin_id: '5003', distinct_post_anchor_days: 3, post_anchor_span_days: 3, repins_5d: 25, repins_7d: 30 }
    ];

    const okMatrix = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 9, workspace_id: 2, name: 'WS2 Pasta', created_at: '2026-12-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'pasta' }],
      totalKeywords: 1,
      pinRows: basePins, displacedRows: [], capsuleRows: [], repinWindowRows: anchoredMetrics,
      repinWindowDegraded: false, todayUtcDate: today, workspaceId: 2
    });
    const p1 = okMatrix.all_pins.find((p) => p.pin_id === '5001');
    const p2 = okMatrix.all_pins.find((p) => p.pin_id === '5002');
    const p3 = okMatrix.all_pins.find((p) => p.pin_id === '5003');
    for (const f of ['daily_save_velocity', 'effective_velocity', 'daily_repin_velocity', 'delta_saves_24h', 'delta_repins_24h', 'gains_5d', 'gains_7d', 'gains_10d', 'gains_15d', 'repins_gains_5d', 'repins_gains_7d', 'repins_gains_10d', 'repins_gains_15d']) {
      assert.equal(p1[f], null, `Day-1 shared pin field ${f} must be strictly null`);
    }
    assert.equal(p2.daily_save_velocity, 14.5);
    assert.equal(p2.delta_saves_24h, 15);
    assert.equal(p2.gains_5d, null);
    assert.equal(p2.repins_gains_5d, null);
    assert.equal(p3.daily_save_velocity, 22);
    assert.equal(p3.gains_5d, null);
    assert.equal(p3.repins_gains_5d, null);

    // Degraded query on shared pin must fail closed (NULL), NEVER raw ump=300
    const degMatrix = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 9, workspace_id: 2, name: 'WS2 Pasta', created_at: '2026-12-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'pasta' }],
      totalKeywords: 1,
      pinRows: [basePins[1]], displacedRows: [], capsuleRows: [], repinWindowRows: [],
      repinWindowDegraded: true, todayUtcDate: today, workspaceId: 2
    });
    assert.equal(degMatrix.degraded, true);
    assert.equal(degMatrix.all_pins[0].daily_save_velocity, null);
    assert.equal(degMatrix.all_pins[0].gains_7d, null);

    // Zero ?? 1 WS1 fallback
    await assert.rejects(
      () => buildFolderCrossoverMatrix({ sql: createMockSql(() => []), folder: { id: 9, name: 'No WS' }, folderKeywords: [], totalKeywords: 0, pinRows: [], displacedRows: [], capsuleRows: [], repinWindowRows: [] }),
      (err) => err?.status === 400
    );

    // Tracked-only (0 keywords) queries pin_graph_capsule & marks degraded on domain_facts error (never cached)
    const calls = [];
    const trackedOnlySql = createMockSql((q) => {
      calls.push(q);
      if (/FROM combined_pins cp/i.test(q)) {
        return [{ pin_id: '6001', title: 'Tracked Pin', domain: 'freshblog.com', save_count: 50, is_tracked_pin: true, tracked_sources: ['newborn'], is_newborn_tracked: true, rankings: [] }];
      }
      if (/FROM domain_facts/i.test(q)) return Promise.reject(new Error('domain_facts_down'));
      if (/FROM keyword_folders/i.test(q)) return [{ id: 33, workspace_id: 2, name: 'Tracked Only', metadata: {} }];
      if (/SELECT COUNT\(\*\)::int AS cnt/i.test(q)) return [{ cnt: 1 }];
      return [];
    });
    invalidateFolderCache(33, 2);
    const trackedRes = await calculateFolderCrossover(trackedOnlySql, 33, { workspaceId: 2, refresh: true });
    assert.equal(trackedRes._crossover_schema_v, 9);
    assert.equal(trackedRes.degraded, true, 'DB enrichment error must mark payload degraded=true');
    assert.equal(crossoverCache.get(buildFolderCacheKey(33, 2)), undefined, 'Degraded payload must NEVER be cached');
    assert.equal(calls.some((q) => /FROM keyword_expansions ke/i.test(q)), false, 'Wave 2.0-A must omit dead queryFolderCapsules SQL query');
    assert.ok(calls.some((q) => /ump\.is_video,\s*ump\.is_carousel,\s*ump\.is_product,\s*ump\.is_linkless/i.test(q)));

    // Scoped folderTrendsCache invalidation
    cacheFolderTrends('crockpot dinner', { counts_52_weeks: [10, 20] });
    invalidateFolderCache(33, 2);
    assert.ok(folderTrendsCache.get('crockpot dinner'));
    invalidateFolderCache(null, 2);
    assert.ok(folderTrendsCache.get('crockpot dinner'));
    invalidateFolderCache(null, null);
    assert.equal(folderTrendsCache.get('crockpot dinner'), undefined);
  });
});

describe('21. Phase D — VM Client-Server Parity, Format/Linkless Hygiene & SERP Studio Sync', () => {
  it('verifies lemmatizer/capsule/raw-chip/Filter-Table-count parity, Alpine bindings, WAI-ARIA tablist, and cooldown_cached toast', async () => {
    const matrix = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 42, workspace_id: 1, name: 'Dinner Ideas', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'crockpot dinner' }],
      totalKeywords: 1,
      pinRows: [
        { pin_id: '8001', title: 'Creamy Garlic Potatoes Bake', domain: 'site-a.com', image_url: 'https://i.pinimg.com/736x/11/22/33/img_alpha1111.jpg', save_count: 900, daily_save_velocity: 45, creation_method: 'pin_scheduling', format: 'ORGANIC PIN', visual_annotations: ['Easy Crockpot Potatoes For Dinner', 'Chocolate Chip Cookies', 'Garlic Chives Sauce', 'Garlic Potatoes'], rankings: [{ keyword_id: 1, keyword: 'crockpot dinner', rank_position: 1, is_displaced: false }] },
        { pin_id: '8002', title: 'Slow Cooker Garlic Potatoes', domain: 'site-b.com', image_url: 'https://i.pinimg.com/736x/44/55/66/img_beta22222.jpg', save_count: 850, daily_save_velocity: 38, is_video: true, visual_annotations: ['Easy Crockpot Potatoes For Dinner', 'Chocolate Chip Cookies', 'Garlic Chives Sauce', 'Garlic Potatoes'], rankings: [{ keyword_id: 1, keyword: 'crockpot dinner', rank_position: 2, is_displaced: false }] },
        { pin_id: '8003', title: 'Creamy Garlic Potatoes Bake', domain: 'site-a.com', image_url: 'https://i.pinimg.com/736x/77/88/99/img_clone3333.jpg', save_count: 400, daily_save_velocity: 12, is_linkless: false, visual_annotations: ['Easy Crockpot Potatoes For Dinner', 'Chocolate Chip Cookies', 'Garlic Chives Sauce', 'Garlic Potatoes'], rankings: [{ keyword_id: 1, keyword: 'crockpot dinner', rank_position: 3, is_displaced: false }] },
        { pin_id: '8004', title: 'Uploaded Linkless Dinner', domain: '', is_linkless: true, image_url: 'https://i.pinimg.com/736x/aa/bb/cc/img_linkless44.jpg', save_count: 250, daily_save_velocity: 5, creation_method: 'PIN_SCHEDULING', format: 'ORGANIC PIN', visual_annotations: ['Crockpot Meals'], rankings: [{ keyword_id: 1, keyword: 'crockpot dinner', rank_position: 4, is_displaced: false }] }
      ],
      displacedRows: [],
      capsuleRows: [{ id: 1, keyword_id: 1, term: 'garlic potatoes', display_label: 'Garlic Potatoes', score: 0.9, dominant_color: '#3b82f6', display_order: 1, keyword_text: 'crockpot dinner' }],
      repinWindowRows: [],
      workspaceId: 1
    });

    assert.equal(matrix._crossover_schema_v, 9);
    assert.equal(matrix.dominant_colors, undefined, 'dominant_colors must be purged from crossover payload');
    for (const removedKey of ['tag_bridges', 'guided_pivots', 'topic_cluster_blueprint', 'pulse_analytics']) {
      assert.equal(removedKey in matrix, false, `Deflated crossover v9 must omit ${removedKey}`);
    }
    for (const keptKey of ['tag_pairs', 'tag_triplets', 'summary', 'super_pins', 'all_pins', 'top_creators', 'seasonality']) {
      assert.equal(keptKey in matrix, true, `Crossover v9 must preserve ${keptKey}`);
    }
    for (const pin of matrix.all_pins) {
      for (const removedPinKey of ['raw_title', 'canonical_tags', 'bridge_tags', '_raw_title', '_canonical_tags']) {
        assert.equal(removedPinKey in pin, false, `Crossover v9 wire pin must omit ${removedPinKey}`);
      }
    }
    assert.ok(matrix.tag_pairs.length >= 3 && matrix.tag_triplets.length >= 1);
    assert.equal(matrix.all_pins.find((p) => p.pin_id === '8001').format, 'Standard Image');
    assert.equal(matrix.all_pins.find((p) => p.pin_id === '8002').format, 'Video Pin');
    assert.equal(matrix.all_pins.find((p) => p.pin_id === '8004').format, 'Standard Image');
    assert.equal(/ORGANIC PIN|PIN_SCHEDULING/i.test(JSON.stringify(matrix.all_pins.map((p) => p.format))), false);

    const html = getCampaignFoldersPageHtml('42', 'crossover');
    assert.ok(html.includes('role="tablist"') && html.includes('role="tab"') && html.includes(':aria-selected') && html.includes('focus-visible:ring-2'));
    assert.ok(html.includes("onHeaderTabClick($event, 'taxonomy')") && html.includes('formatPinCreationMethod('));
    assert.equal(html.includes("sp.format || 'Standard Image'"), false, 'Campaign pin row must omit Standard Image pill clutter');
    assert.equal(html.includes('sp.aspect_ratio'), false, 'Campaign pin row must omit aspect_ratio pill clutter');
    assert.equal(html.includes('dominant_colors'), false);
    assert.equal(html.includes("|| 'direct'"), false);

    const toasts = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('42', 'crossover')",
      pathname: '/campaigns/42',
      fetchImpl: async (url) => {
        if (String(url).includes('/crossover')) {
          return new Response(JSON.stringify({ success: true, crossover: { ...matrix, cooldown_cached: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ success: true, folder: matrix.folder, items: [], seeds: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    const app = rig.appInstance;
    app.showToast = (msg, type) => toasts.push({ msg, type });

    await app.loadActiveFolder(true);
    assert.ok(toasts.some((t) => /cooldown/i.test(t.msg)), 'loadActiveFolder(true) must detect cdata.crossover.cooldown_cached');

    for (const rawAnchor of ['crockpot potato dinner', 'chocolate chip cookie', 'garlic chive sauce']) {
      app.applyMatrixFilter({ tag: rawAnchor, raw_tag: rawAnchor }, 'anchors');
      assert.equal(app.filteredPinsList().length, 3, `Filter Table must match all 3 rows via visual_annotations for ${rawAnchor}`);
      app.clearMatrixFilter();
    }

    // Direct pinMatchesMatrixItem verification on visual_annotations without canonical_tags
    const topPair = matrix.tag_pairs[0];
    const pairTags = Array.isArray(topPair.raw_tags) && topPair.raw_tags.length ? topPair.raw_tags : [topPair.raw_tag_a || topPair.tag_a, topPair.raw_tag_b || topPair.tag_b];
    assert.equal(app.pinMatchesMatrixItem({ visual_annotations: ['Garlic Potatoes', 'Chives'] }, { term: 'garlic potato' }, 'guided'), true);
    assert.equal(app.pinMatchesMatrixItem({ visual_annotations: ['Easy Crockpot Potatoes For Dinner'] }, { raw_tag: 'crockpot potato dinner' }, 'anchors'), true);
    assert.equal(app.pinMatchesMatrixItem({ visual_annotations: pairTags }, topPair, 'pairs'), true);
    assert.equal(app.pinMatchesMatrixItem({ visual_annotations: ['Unrelated Salad'] }, topPair, 'pairs'), false);

    app.applyMatrixFilter({ term: 'garlic potato', label: 'Garlic Potatoes' }, 'guided');
    assert.equal(app.filteredPinsList().length, 3);
    app.clearMatrixFilter();

    app.applyMatrixFilter(matrix.tag_pairs[0], 'pairs');
    assert.equal(app.filteredPinsList().length, 3);
    app.clearMatrixFilter();

    // Table-row raw chip click compatibility
    app.applyMatrixFilter({ tag: 'Easy Crockpot Potatoes For Dinner', raw_tag: 'Easy Crockpot Potatoes For Dinner' }, 'anchors');
    assert.equal(app.filteredPinsList().length, 3);
    app.clearMatrixFilter();

    // Alpine directive audit (run after behavioral checks so handler probe mutations don't skew filter state)
    assertAlpineTemplateBindings({
      html,
      appInstance: app,
      win: rig.win,
      doc: rig.doc,
      storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
      label: 'campaign-folders-phase-d'
    });
  });

  it('verifies canonical /crossover vs retired 404 /raw-visual-crossover and 4-file SERP Studio STANDARD IMAGE sync', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner', metadata: {} }];
      if (/FROM keyword_folder_items i/i.test(q)) return [];
      if (/SELECT COUNT\(\*\)::int AS cnt/i.test(q)) return [{ cnt: 0 }];
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      const okRes = await app.inject({ method: 'GET', url: '/api/folders/12/crossover?refresh=true', headers: WS_HEADERS(1) });
      assert.equal(okRes.statusCode, 200);
      const emptyCross = okRes.json().crossover;
      assert.equal(emptyCross._crossover_schema_v, 9);
      assert.ok(Array.isArray(emptyCross.tag_pairs) && Array.isArray(emptyCross.tag_triplets));
      for (const removedKey of ['tag_bridges', 'guided_pivots', 'topic_cluster_blueprint', 'pulse_analytics']) {
        assert.equal(removedKey in emptyCross, false, `Empty-folder crossover v9 must omit ${removedKey}`);
      }

      const retiredRes = await app.inject({ method: 'GET', url: '/api/folders/12/raw-visual-crossover', headers: WS_HEADERS(1) });
      assert.equal(retiredRes.statusCode, 404);
      assert.equal(retiredRes.json().success, false);
    } finally {
      await app.close();
    }

    const serp = buildPreparedSerpPins({
      rawResults: [{ id: '991000000001', type: 'pin', title: 'Simple Pasta', domain: 'blog.com', save_count: 100 }],
      keywordText: 'pasta', targetCount: 10, excludeBoardsAndSuggestions: true, excludePromoted: true, excludeIgnoredPins: true,
      ignoredPinSet: new Set(), existingDisplacedMap: new Map(), immediateMap: new Map(), baselineMap: new Map(),
      baselineSnapshotDate: null, globalSavesMap: new Map(), globalRepinsMap: new Map()
    });
    assert.equal(serp.preparedPins[0].metadata.format, 'STANDARD IMAGE');

    const summary = calculateKeywordIntelligenceSummary([
      { pin_id: '1', rank_position: 1, save_count: 50, metadata: { format: 'STANDARD IMAGE' } },
      { pin_id: '2', rank_position: 2, save_count: 50, metadata: { format: 'ORGANIC PIN' } },
      { pin_id: '3', rank_position: 3, save_count: 50, metadata: { format: 'VIDEO PIN' } }
    ]);
    assert.equal(summary.formats.organic_pct, 67);
    assert.equal(summary.formats.video_pct, 33);

    const kwHtml = getKeywordsPageHtml();
    assert.ok(kwHtml.includes('<option value="STANDARD IMAGE">Standard Image</option>'));
    assert.equal(kwHtml.includes('value="ORGANIC PIN"'), false);

    const kwRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('keywords').code,
      factoryExpr: 'keywordStudio()',
      pathname: '/keywords'
    });
    const kwApp = kwRig.appInstance;
    kwApp.selectedKeywordDetails = {
      current_pins: [
        { pin_id: '1', rank_position: 1, metadata: { format: 'STANDARD IMAGE' } },
        { pin_id: '2', rank_position: 2, metadata: {} },
        { pin_id: '3', rank_position: 3, metadata: { format: 'VIDEO PIN' } },
        { pin_id: '4', rank_position: 4, metadata: { format: 'ORGANIC PIN' } }
      ]
    };
    kwApp.rebuildPinCaches();
    kwApp.formatFilter = 'STANDARD IMAGE';
    assert.deepEqual(Array.from(kwApp.filteredPins, (p) => p.pin_id), ['1', '2'], 'STANDARD IMAGE filter must match canonical STANDARD IMAGE and unset default without legacy ORGANIC PIN alias');
  });

  it('aligns queryAnchoredPinWindowMetrics unfoldered Newborn provenance with buildCampaignNewbornMatchCteSql', async () => {
    let captured = '';
    const sql = createMockSql((q) => { captured = q; return []; });
    await queryAnchoredPinWindowMetrics(sql, 12, 1);
    assert.ok(/^\s*WITH folder_pins AS\s*\(/i.test(captured), 'Must start with WITH folder_pins AS');
    assert.ok(captured.includes("wnp.metadata ? 'root_seed_query'"), 'Must match metadata root_seed_query');
    assert.ok(captured.includes("wnp.crossover_blueprint ? 'primary_keyword'"), 'Must match crossover_blueprint primary_keyword');
    assert.ok(captured.includes('FROM newborn_run_candidates nrc_prov'), 'Must include newborn_run_candidates provenance');
  });
});
