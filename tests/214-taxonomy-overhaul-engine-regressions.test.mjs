/**
 * tests/214-taxonomy-overhaul-engine-regressions.test.mjs
 *
 * Taxonomy Studio overhaul — offline backend regression suite (0 node:fs, 0 network, loopback-only):
 * - B.1/H2/N5: slim `_leanSummary` dictionary (cache hit, write eviction), `buildTaxonomyEntrySummary` O(1) fast-path
 *   parity vs full-payload path, `serp-dossier-list` lean scalar parity.
 * - H3/I3/N1/N6: inverted unigram + numeric-bigram phrase index parity vs fallback scan, modifier-mode OR parity,
 *   sparse `match_mode: 'modifier'`, annotation-backed exact metrics, disjoint UNION ALL + single lean batch hydration,
 *   non-`all` surfaces skip `queryScopedKeywordsAndPivots`.
 * - H5/I4: deferred post-LIMIT inspector SQL + `sortPinRecordsInMemory` tie-breaker parity ('saves' / 'age').
 * - H6/N7: single SSOT `< 65 KiB` wire budget on campaign & keyword `/taxonomy` and `/taxonomy/pins`.
 * - H14: sync guard (scoped overnight allow + manual trigger, unscoped 409, cooldown 429, release on throw / non-202).
 * - H7/I5: route-scoped SSR `taxonomy_seed` (<= 3,584 B @ 18ws/35f) and 0 B delta on `/campaigns/:id`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { slugifyInterestTerm } from '../src/domain/interest-slug.mjs';
import { STANDALONE_TREE_KEY } from '../src/domain/taxonomy-tree.mjs';
import { requestContextStorage } from '../src/http/security-and-response.mjs';
import { getWorkspaceCacheRegistryStats, invalidateFolderCache, invalidateWorkspaceCaches, leanTaxonomyDictCache, scopedTaxonomyCache } from '../src/lib/cache-registry.mjs';
import { buildTaxonomyEntrySummary } from '../src/modules/keywords/taxonomy-sql-shared.mjs';
import { getInterestTaxonomyCacheEntries, getLeanInterestTaxonomyCacheEntries, setInterestTaxonomyCacheEntry } from '../src/modules/keywords/trends-cache.mjs';
import { enrichKeywordExpansionsLean } from '../src/modules/keywords/serp-dossier-list.mjs';
import { buildEphemeralPhraseIndex, computePhrasePinMetrics } from '../src/modules/keywords/campaign-taxonomy-helpers.mjs';
import { indexAndMineScopedPins } from '../src/modules/keywords/scoped-taxonomy-apriori.mjs';
import { buildScopedBaseCacheKey } from '../src/modules/keywords/scoped-taxonomy-compute.mjs';
import { getScopedTaxonomyIntelligence, getScopedTaxonomyPins } from '../src/modules/keywords/scoped-taxonomy-engine.mjs';
import * as studioPayloadModule from '../src/modules/keywords/campaign-taxonomy-studio-payload.mjs';
import { executeTaxonomySyncRoute } from '../src/routes/route-helpers.mjs';
import { resolveAndAttachSsrBootstrap } from '../src/routes/ssr-bootstrap.mjs';
import { serializeSafeJsonForInlineScript } from '../src/ui/client-assets.mjs';
import { TEST_API_KEY, TWO_WORKSPACES_FIXTURE as TWO_WS, createMockSql, makeWsHeaders as H, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const WIRE_CAP = 65 * 1024;
const bytesOf = (v) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8');
const GH_ENV = { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' };
const LEAN_ROW = { slug: 'boho-rug', mapped: true, interest_id: '7001', name: 'Boho Rug', url_name: 'boho-rug', canonical_url: 'https://www.pinterest.com/ideas/boho-rug/7001/', search_volume: 42000, has_explicit_volume: true, breadcrumbs: ['Home Decor', 'Rugs'], updated_at: '2026-12-20T00:00:00Z', expires_at: '2027-01-20T00:00:00Z' };

const PIN = (n, title, tags, o = {}) => ({
  row_kind: 'pin', pin_id: String(910000000000 + n), kw_ids: [71], surfaces: ['active_serp'], is_tombstoned: false, rank_position: n,
  title, domain: `d${n}.example`, save_count: 100, daily_save_velocity: 5, created_at_pinterest: '2026-12-01T00:00:00Z', visual_annotations: tags, ...o
});
const UNIVERSE_PINS = [
  PIN(1, 'Bento Lunch Box', ['Bento Lunch', 'Meal Prep'], { save_count: 900, daily_save_velocity: 1, created_at_pinterest: '2026-12-05T00:00:00Z' }),
  PIN(2, 'Bento Lunch Ideas For Kids', [], { save_count: 900, daily_save_velocity: 40, created_at_pinterest: '2026-12-05T00:00:00Z' }),
  PIN(3, 'Easy Sheet Pan Dinner Recipe', ['Sheet Pan Dinner'], { save_count: 900, daily_save_velocity: 2, created_at_pinterest: '2026-12-07T00:00:00Z' }),
  PIN(4, 'Sheet Pan Chicken', ['Sheet Pan Dinner', 'Meal Prep'], { save_count: null, daily_save_velocity: 30, created_at_pinterest: '2026-12-09T00:00:00Z' }),
  PIN(5, 'Healthy Weeknight Plate', ['Healthy Sheet Pan Dinner Ideas'], { save_count: 300, daily_save_velocity: 50, created_at_pinterest: null }),
  PIN(6, 'Quick Snack Board', ['Quick Snack'], { save_count: 50, daily_save_velocity: 3 })
];
const COUNTS_ROW = { row_kind: 'counts', all_count: 6, active_serp_count: 6, displaced_vault_count: 0, newborn_count: 0, related_count: 0, zero_annotation_pins_count: 1, tombstoned_annotated_pins_count: 0 };

function makeCampaignSql({ captured = [], universe = [COUNTS_ROW, ...UNIVERSE_PINS], coldRows = null, keyword = false } = {}) {
  return createMockSql((q, vals) => {
    captured.push({ q, vals });
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {} }];
    if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: { taxonomy_refresh_days: 7 } }];
    if (/AS row_kind/i.test(q)) return universe;
    if (/total_matching/i.test(q)) return coldRows || [];
    if (/FROM pinterest_interest_taxonomy pit/i.test(q)) {
      return [{ slug: 'easy-sheet-pan-dinner', mapped: true, interest_id: '9010', name: 'Easy Sheet Pan Dinner', canonical_url: 'https://www.pinterest.com/ideas/easy-sheet-pan-dinner/9010/', search_volume: 180000, has_explicit_volume: true, breadcrumbs: ['Food', 'Dinner'], updated_at: '2026-12-09T02:00:00Z' }];
    }
    if (/SELECT tk\.keyword FROM keyword_folder_items/i.test(q)) return [{ keyword: 'bento lunch' }, { keyword: 'easy sheet pan dinner' }];
    if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) {
      return [{ keyword_id: 71, term: 'bento lunch', slug: 'bento-lunch', search_volume: null }, { keyword_id: 72, term: 'easy sheet pan dinner', slug: 'easy-sheet-pan-dinner', search_volume: null }];
    }
    if (/FROM tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, term: 'bento lunch', slug: 'bento-lunch', search_volume: null }];
    if (/FROM keyword_expansions ke/i.test(q)) {
      return [
        { id: 91, term: 'sheet pan dinner ideas', expanded_term: 'sheet pan dinner ideas', source_type: 'ideas_pivot', slug: 'sheet-pan-dinner-ideas', search_volume: 9000 },
        { id: 92, term: 'dinner sheet', expanded_term: 'dinner sheet', source_type: 'ideas_pivot', slug: 'dinner-sheet', search_volume: 100 }
      ];
    }
    return keyword ? [] : [];
  });
}
const campOpts = (o = {}) => ({ scope: 'campaign', folderId: 12, workspaceId: 1, surface: 'all', ...o });

describe('214.1 B.1 slim lean dictionary, fast-path summary & serp-dossier-list parity', () => {
  it('stores pre-classified _leanSummary payloads, hits/evicts the dict cache and matches the full-payload summary', async () => {
    const calls = [];
    const sql = createMockSql((q) => { calls.push(q); return /SELECT pit\.slug/i.test(q) ? [LEAN_ROW, { slug: 'zero-vol', mapped: true, interest_id: '7002', search_volume: 0, has_explicit_volume: false, breadcrumbs: ['Home Decor'], updated_at: '2026-12-20T00:00:00Z' }, { slug: 'nope', mapped: false, updated_at: '2026-12-20T00:00:00Z' }] : []; });
    const lean = await getLeanInterestTaxonomyCacheEntries(sql, ['Boho Rug', 'zero vol', 'nope']);
    assert.equal(/\bpit\.name\b/i.test(calls[0]), false, 'RT-1: lean batch SQL must omit pit.name');
    const entry = lean.get('boho-rug');
    const unmappedEntry = lean.get('nope');
    for (const [lbl, e] of [['mapped', entry], ['unmapped', unmappedEntry]]) {
      assert.deepEqual([Object.isFrozen(e), Object.isFrozen(e.payload)], [true, true], `RT-NEW-2: frozen lean ${lbl} entry & payload`);
      assert.throws(() => { e.updated_at = 'mut'; }, TypeError);
      assert.throws(() => { e.payload.search_volume = 1; }, TypeError);
    }
    assert.deepEqual(Object.keys(entry).sort(), ['payload', 'updated_at']);
    assert.equal(entry.payload._leanSummary, true);
    for (const dead of ['id', 'key', 'url_name', 'slug', 'name', 'seo_breadcrumbs', 'seo_breadcrumb_links', 'expires_at', 'hit', 'related_interests', 'ideas_pivots']) {
      assert.equal(dead in entry.payload || dead in entry, false, `lean dict must not store duplicate ${dead}`);
    }
    assert.ok(bytesOf(entry) < 475, `lean entry ${bytesOf(entry)} B must stay < 475 B`);
    assert.deepEqual(Object.keys(unmappedEntry.payload).sort(), ['_leanSummary', 'canonical_url', 'has_explicit_volume', 'interest_id', 'mapped', 'search_volume']);

    const readsAfterFirst = calls.length;
    const again = await getLeanInterestTaxonomyCacheEntries(sql, ['Boho Rug']);
    assert.equal(calls.length, readsAfterFirst, 'repeat lean lookup must be a leanTaxonomyDictCache hit (0 PG reads)');
    assert.equal(again.get('boho-rug'), entry);
    assert.ok(leanTaxonomyDictCache.size >= 3);

    const full = await getInterestTaxonomyCacheEntries(sql, ['Boho Rug', 'zero vol', 'nope']);
    assert.match(calls.at(-1), /\bpit\.name\b/i, 'RT-1: full batch SQL still selects pit.name');
    const pick = (s) => ({ status: s.taxonomy_status, mapped: s.mapped, vol: s.search_volume, id: s.interest_id, url: s.canonical_url, sa: s.is_standalone, tree: s.category_tree, parent: s.parent_branch, ts: s.taxonomy_updated_at });
    for (const slug of ['boho-rug', 'zero-vol', 'nope']) {
      const fast = buildTaxonomyEntrySummary(slug, lean.get(slug).payload, lean.get(slug).updated_at);
      const slow = buildTaxonomyEntrySummary(slug, full.get(slug).payload, full.get(slug).updated_at);
      assert.deepEqual(pick(fast), pick(slow), `fast-path summary parity for ${slug}`);
    }
    const mutableSum = buildTaxonomyEntrySummary('boho-rug', entry.payload, entry.updated_at);
    assert.equal(Object.isFrozen(mutableSum), false, 'RT-NEW-2: buildTaxonomyEntrySummary must return a fresh mutable summary');
    mutableSum.search_volume = 999;
    assert.deepEqual([mutableSum.search_volume, entry.payload.search_volume], [999, 42000]);
    assert.deepEqual([buildTaxonomyEntrySummary('zero-vol', lean.get('zero-vol').payload).search_volume, buildTaxonomyEntrySummary('boho-rug', entry.payload).category_tree], [null, 'Home Decor > Rugs']);

    const { expansions } = await enrichKeywordExpansionsLean(sql, { keyword: { keyword: 'boho rug' }, rawExpansions: [{ expanded_term: 'Boho Rug' }, { expanded_term: 'Zero Vol' }, { expanded_term: 'Nope' }] });
    assert.deepEqual(expansions.map((e) => [e.search_volume, e.interest_id, e.idea_url]), [[42000, '7001', 'https://www.pinterest.com/ideas/boho-rug/7001/'], [null, '7002', null], [null, null, null]]);

    await setInterestTaxonomyCacheEntry(sql, 'Boho Rug', { mapped: true, interest_id: '7001', name: 'Boho Rug', search_volume: 55000 });
    const beforeEvictRead = calls.length;
    await getLeanInterestTaxonomyCacheEntries(sql, ['Boho Rug']);
    assert.equal(calls.length, beforeEvictRead + 1, 'taxonomy write must evict the slug from leanTaxonomyDictCache');
  });
});

describe('214.2 H3/I3/N1/N6 inverted phrase engine & pivot hydration', () => {
  it('keeps unigram/bigram/intersection phrase metrics 1:1 with the fallback scan (incl. missing bigram -> zero)', () => {
    const vocab = ['sheet', 'pan', 'dinner', 'easy', 'bento', 'lunch', 'meal', 'prep', 'ideas', 'kids', 'healthy', 'quick'];
    let seed = 1234567;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const phrase = (len) => Array.from({ length: len }, () => vocab[Math.floor(rand() * vocab.length)]).join(' ');
    const rows = Array.from({ length: 400 }, (_, i) => ({
      pin_id: String(920000000000 + i), title: i === 0 ? 'alpha solo' : (i === 1 ? 'omega solo' : phrase(2 + (i % 4))),
      save_count: (i * 37) % 1000, daily_save_velocity: i % 7 === 0 ? null : (i % 13) + 0.5,
      is_tombstoned: i % 31 === 0, visual_annotations: Array.from({ length: i % 4 }, () => phrase(1 + Math.floor(rand() * 3)))
    }));
    const mined = indexAndMineScopedPins(rows, { totalScopedPins: rows.length });
    assert.ok(mined.tokenToPinIdxs instanceof Map && mined.tokenToPinIdxs.get('sheet').every((v, k, a) => k === 0 || a[k - 1] < v), 'token postings ascending');
    const idx = buildEphemeralPhraseIndex(mined.pinProjections, mined.tokenToPinIdxs);
    assert.ok(idx.base >= 65536 && idx.bigramToPinIdxs.size > 0 && [...idx.bigramToPinIdxs.keys()].every((k) => typeof k === 'number'));
    const probes = ['sheet', 'lunch', 'sheet-pan', 'pan-sheet', 'easy-sheet-pan', 'sheet-pan-dinner-ideas', 'bento-lunch-kids', 'alpha-omega', 'unknownword', 'sheet-unknownword', 'sheet--pan'];
    for (let i = 0; i < 40; i++) probes.push(slugifyInterestTerm(phrase(1 + (i % 4))));
    for (const p of probes) {
      assert.deepEqual(computePhrasePinMetrics(p, mined.pinProjections, idx), computePhrasePinMetrics(p, mined.pinProjections), `phrase parity for "${p}"`);
    }
    assert.ok(idx.tokenIds.has('alpha') && idx.tokenIds.has('omega') && !idx.bigramToPinIdxs.has(idx.tokenIds.get('alpha') * idx.base + idx.tokenIds.get('omega')));
    assert.deepEqual(computePhrasePinMetrics('alpha-omega', mined.pinProjections, idx), { pin_count: 0, tombstoned_count: 0, total_saves: 0, avg_saves: null, daily_save_velocity: null, avg_velocity: null, pin_idxs: [] });
  });

  it('emits sparse match_mode only on non-annotation pivots, keeps exact annotation metrics, hydrates pivots in one lean batch', async () => {
    invalidateFolderCache();
    const captured = [];
    const sql = makeCampaignSql({ captured });
    const j = await getScopedTaxonomyIntelligence(sql, campOpts({ tab: 'top', tabLimit: 40, refresh: true }));
    const bySlug = new Map(j.tabs.top_interests.map((r) => [r.slug, r]));
    const bento = bySlug.get('bento-lunch');
    assert.deepEqual([bento.match_mode, bento.pin_count, bento.is_tracked], [undefined, 1, true], 'N6: annotation-backed keyword keeps exact annotation pin metrics (0 phrase scans)');
    const easy = bySlug.get('easy-sheet-pan-dinner');
    assert.deepEqual([easy.match_mode, easy.pin_count, easy.search_volume], ['modifier', 1, 180000], 'N1/I3: modifier pivot hydrated from lean dict');
    assert.equal(easy.branch, 'Food > Dinner');
    assert.deepEqual([bySlug.get('sheet-pan-dinner-ideas')?.match_mode, bySlug.get('sheet-pan-dinner-ideas')?.pin_count], ['modifier', 1]);
    if (bySlug.has('dinner-sheet')) assert.equal(bySlug.get('dinner-sheet').pin_count, 0);
    for (const ann of ['meal-prep', 'sheet-pan-dinner', 'quick-snack']) assert.equal(bySlug.get(ann)?.match_mode, undefined, `annotation row ${ann} must omit match_mode`);
    assert.deepEqual([j.telemetry.velocity_ready_pins, typeof j.telemetry.mapped_pct], [6, 'number']);

    const expSql = captured.filter((c) => /FROM keyword_expansions ke/i.test(c.q)).map((c) => c.q).join('\n');
    assert.ok(/UNION ALL/.test(expSql) && /ke\.folder_id = \$\d+/.test(expSql) && /ke\.folder_id IS NULL OR ke\.folder_id <> \$\d+/.test(expSql), 'disjoint 2-branch UNION ALL (no OR scan)');
    assert.equal(/\bOR ke\.seed_keyword_id IN\b/i.test(expSql), false);
    const pivotSql = captured.filter((c) => /FROM keyword_expansions ke|FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(c.q)).map((c) => c.q).join('\n');
    assert.equal(/pinterest_interest_taxonomy/i.test(pivotSql), false, 'queryScopedKeywordsAndPivots must not join pinterest_interest_taxonomy');
    const leanReads = captured.filter((c) => /FROM pinterest_interest_taxonomy pit/i.test(c.q));
    assert.equal(leanReads.length, 1, 'annotation + tuple + pivot slugs hydrate in ONE lean batch');
    const batch = leanReads[0].vals.find(Array.isArray);
    for (const s of ['bento-lunch', 'meal-prep', 'easy-sheet-pan-dinner', 'sheet-pan-dinner-ideas', 'dinner-sheet']) assert.ok(batch.includes(s), `lean batch must include ${s}`);

    const capNon = [];
    const nonAll = await getScopedTaxonomyIntelligence(makeCampaignSql({ captured: capNon }), campOpts({ surface: 'active_serp', tab: 'top', tabLimit: 40, refresh: true }));
    assert.equal(capNon.some((c) => /FROM keyword_expansions ke/i.test(c.q)), false, 'non-all surface must skip queryScopedKeywordsAndPivots');
    assert.ok(capNon.some((c) => /SELECT tk\.keyword FROM keyword_folder_items/i.test(c.q)));
    assert.equal(nonAll.tabs.top_interests.some((r) => r.match_mode || r.slug === 'easy-sheet-pan-dinner'), false);
    assert.equal(nonAll.tabs.top_interests.find((r) => r.slug === 'bento-lunch')?.is_tracked, true, 'tracked slug set still marks annotation rows');
  });

  it('matches modifier-mode pins by OR-union with 1:1 parity vs a brute-force word-boundary scan (warm index, 0 SQL)', async () => {
    invalidateFolderCache();
    const captured = [];
    const sql = makeCampaignSql({ captured });
    await getScopedTaxonomyIntelligence(sql, campOpts());
    const brute = (tags) => UNIVERSE_PINS.filter((p) => tags.some((t) => [slugifyInterestTerm(p.title), ...p.visual_annotations.map(slugifyInterestTerm)].some((s) => `-${s}-`.includes(`-${t}-`)))).map((p) => p.pin_id).sort();
    for (const tags of [['sheet-pan-dinner', 'bento-lunch'], ['ideas'], ['lunch-box'], ['dinner-sheet'], ['pan-dinner-ideas', 'snack']]) {
      const before = captured.length;
      const r = await getScopedTaxonomyPins(sql, campOpts({ tags, mode: 'modifier', limit: 50 }));
      assert.equal(captured.slice(before).some((c) => /total_matching/i.test(c.q)), false, 'warm modifier match must not hit SQL');
      assert.deepEqual(r.pins.map((p) => p.pin_id).sort(), brute(tags), `modifier OR parity for ${tags.join('|')}`);
      assert.equal(r.total, brute(tags).length);
    }
  });
});

describe('214.3 H5/I4 post-LIMIT inspector SQL & in-memory tie-breaker parity', () => {
  it('pages before velocity laterals on saves/age and sorts warm records with identical tie-breakers', async () => {
    const coldRows = UNIVERSE_PINS.slice(0, 2).map((p) => ({ ...p, total_matching: 77 }));
    for (const sort of ['saves', 'age', 'velocity']) {
      invalidateFolderCache();
      const captured = [];
      const r = await getScopedTaxonomyPins(makeCampaignSql({ captured, coldRows }), campOpts({ tags: ['bento-lunch'], sort, refresh: true }));
      const q = captured.find((c) => /total_matching/i.test(c.q)).q.replace(/\s+/g, ' ');
      assert.deepEqual([r.total, r.pins.length, typeof r.pins[0].pin_age_days], [77, 2, 'number']);
      if (sort === 'velocity') { assert.equal(q.includes('paged_pins'), false); continue; }
      const iPaged = q.indexOf('paged_pins AS MATERIALIZED');
      const iLimit = q.indexOf('LIMIT $', iPaged);
      assert.ok(iPaged > 0 && iLimit > iPaged, `${sort}: paged_pins CTE must paginate`);
      assert.ok(q.indexOf('ws_pin_anchors') > iLimit && (q.match(/ws_vel ON TRUE/g) || []).length === 1 && q.indexOf('ws_vel ON TRUE') > iLimit, `${sort}: velocity anchors + laterals only after LIMIT`);
      assert.equal(q.slice(q.indexOf('deduped_pins AS'), iPaged).includes('ws_vel'), false);
      const order = sort === 'saves' ? 'dp._sort_saves DESC NULLS LAST, dp._sort_created DESC NULLS LAST, dp.pin_id ASC' : 'dp._sort_created DESC NULLS LAST, dp._sort_saves DESC NULLS LAST, dp.pin_id ASC';
      assert.ok(q.includes(order) && q.trim().endsWith('ORDER BY sp._page_rn;'), `${sort}: page ordering`);
    }

    invalidateFolderCache();
    const sql = makeCampaignSql();
    await getScopedTaxonomyIntelligence(sql, campOpts());
    const ids = async (sort) => (await getScopedTaxonomyPins(sql, campOpts({ tags: ['sheet-pan-dinner', 'bento-lunch'], mode: 'modifier', sort }))).pins.map((p) => Number(p.pin_id) - 910000000000);
    assert.deepEqual(await ids('saves'), [3, 1, 2, 5, 4], 'saves -> created DESC -> pin_id ASC (velocity never breaks ties)');
    assert.deepEqual(await ids('age'), [4, 3, 1, 2, 5], 'age -> saves DESC -> pin_id ASC, NULL created last');
    assert.deepEqual(await ids('velocity'), [5, 2, 4, 3, 1]);
  });
});

describe('214.4 H6/N7 single SSOT < 65 KiB wire budget', () => {
  it('caps campaign & keyword /taxonomy and /taxonomy/pins under stress with one budget owner', async () => {
    assert.equal('enforceTaxonomyWireBudget' in studioPayloadModule, false, 'duplicate studio-payload wire budget must be deleted');
    const longTag = (i) => `Extraordinarily Long Niche Interest Descriptor ${i} With Seasonal Modifier`;
    const stressPins = Array.from({ length: 1200 }, (_, i) => PIN(100 + i, `Stress Pin ${i} ${'x'.repeat(120)}`, Array.from({ length: 9 }, (_, k) => longTag((i * 9 + k) % 3200)), { save_count: 1000 + i }));
    const fat = (n) => Array.from({ length: n }, (_, i) => ({ ...PIN(5000 + i, `Fat ${i} ${'T'.repeat(480)}`, Array.from({ length: 9 }, (_, k) => longTag(k))), destination_url: `https://shop.example/${'p'.repeat(900)}/${i}`, image_url: `https://i.pinimg.com/736x/${'a'.repeat(200)}${i}.jpg`, total_matching: 500 }));
    assert.ok(bytesOf(fat(50)) > WIRE_CAP, 'stress fixture must exceed the cap pre-budget');
    for (const [label, url, n] of [
      ['campaign /taxonomy', '/api/folders/12/taxonomy?surface=all&tab=top&tab_limit=40', 0],
      ['keyword /taxonomy', '/api/keywords/71/taxonomy?surface=all&tab=top&tab_limit=40', 0],
      ['campaign /taxonomy/pins', '/api/folders/12/taxonomy/pins?surface=all&tags=bento-lunch&limit=50&sort=saves&refresh=true', 50],
      ['keyword /taxonomy/pins', '/api/keywords/71/taxonomy/pins?surface=all&tags=bento-lunch&limit=100&sort=saves&refresh=true', 100]
    ]) {
      invalidateFolderCache();
      invalidateWorkspaceCaches(1);
      const app = await createPooledTestApp({ sql: makeCampaignSql({ universe: [{ ...COUNTS_ROW, all_count: 1200 }, ...stressPins], coldRows: fat(n || 1) }) });
      try {
        const res = await app.inject({ method: 'GET', url, headers: H(1) });
        assert.equal(res.statusCode, 200, `${label}: ${res.body.slice(0, 300)}`);
        assert.ok(bytesOf(res.body) < WIRE_CAP, `${label} wire ${bytesOf(res.body)} B must stay < 65 KiB`);
        const j = res.json();
        if (n) assert.ok(j.pins.length > 0 && j.pins.length < n && j.total === 500, `${label}: budget trims pins but preserves total`);
        else assert.ok(j.tabs.top_interests.length > 0 && Array.isArray(j.category_capsules));
      } finally { await app.close(); }
    }
  });
});

const fakeReply = () => {
  const h = {};
  return { sent: false, statusCode: 200, body: null, headers: h, code(s) { this.statusCode = s; return this; }, status(s) { this.statusCode = s; return this; }, header(k, v) { h[String(k).toLowerCase()] = v; return this; }, getHeader: (k) => h[String(k).toLowerCase()], hasHeader: (k) => String(k).toLowerCase() in h, removeHeader(k) { delete h[String(k).toLowerCase()]; return this; }, type() { return this; }, send(p) { this.body = typeof p === 'string' ? JSON.parse(p) : p; this.sent = true; return this; } };
};
const overnightRow = () => ({ payload: { active: true, stage: 'taxonomy_harvester', workflow: 'taxonomy-harvester.yml', workspace_scope: 'all' }, expires_at: new Date(Date.now() + 120_000).toISOString(), updated_at: new Date().toISOString() });
const makeSyncSql = ({ overnight = true } = {}) => createMockSql((q) => {
  if (/FROM workspaces w/i.test(q)) return TWO_WS;
  if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
  if (/FROM public\.trends_cache/i.test(q) && /SELECT/i.test(q)) return overnight ? [overnightRow()] : [];
  if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {} }];
  if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, execution_mode: 'fleet', extraction_targets: {} }];
  return [];
});

describe('214.5 H14 Sync Now overnight guard & fleet dispatch cooldown', () => {
  it('allows scoped manual dispatch during overnight, 429s repeats, releases on throw/non-202 and 409s unscoped sweeps', async () => {
    let clockMs = Date.parse('2026-12-25T12:00:00Z');
    const env = { ...GH_ENV, PAE_FLEET_DISPATCH_COOLDOWN_MS: '8000', PAE_FLEET_DISPATCH_NOW_FN: () => clockMs };
    const app = await createPooledTestApp({ sql: makeSyncSql(), env });
    const dispatched = [];
    let ghStatus = 204;
    try {
      await withMockedGlobalFetch(async (_u, init) => { dispatched.push(JSON.parse(init.body)); return new Response(ghStatus >= 400 ? 'upstream' : null, { status: ghStatus }); }, async () => {
        const post = (url, body = {}) => app.inject({ method: 'POST', url, headers: H(1), payload: JSON.stringify(body) });
        const r1 = await post('/api/folders/12/taxonomy/sync');
        assert.equal(r1.statusCode, 202, r1.body);
        assert.equal(r1.json().retry_after_seconds, 8);
        assert.deepEqual([dispatched[0].inputs.trigger_source, Object.hasOwn(dispatched[0].inputs, 'shard_cap')], ['manual', false]);
        const r2 = await post('/api/folders/12/taxonomy/sync');
        assert.deepEqual([r2.statusCode, r2.json().error, dispatched.length], [429, 'FLEET_DISPATCH_COOLDOWN', 1]);
        assert.ok(r2.json().retry_after_seconds >= 1 && r2.json().message);
        assert.equal((await post('/api/folders/12/taxonomy/sync', [1, 2])).statusCode, 400, 'array body must be rejected');
        ghStatus = 500;
        const rFail = await post('/api/keywords/71/taxonomy/sync');
        assert.ok(rFail.statusCode >= 500 && rFail.statusCode !== 202, `expected 5xx upstream dispatch failure, got ${rFail.statusCode}`);
        ghStatus = 204;
        const rRetry = await post('/api/keywords/71/taxonomy/sync');
        assert.equal(rRetry.statusCode, 202, `non-202 dispatch must release the cooldown slot: ${rRetry.body}`);
        clockMs += 9000;
        assert.equal((await post('/api/folders/12/taxonomy/sync')).statusCode, 202, 'cooldown expires after retry window');
      });
    } finally { await app.close(); }

    const fakeApp = {};
    const run = async ({ sql = makeSyncSql(), body = {}, folderId = 12, keywordId = null, dispatchFn }) => {
      const reply = fakeReply();
      const request = { paeApi: { sql, workspaceId: 1, env: { ...GH_ENV, PAE_FLEET_DISPATCH_COOLDOWN_MS: '5000' } }, json: async () => body };
      let caught = null;
      const out = await requestContextStorage.run({ reply }, () => executeTaxonomySyncRoute(fakeApp, request, reply, { mode: 'campaign_sync', folderId, keywordId, dispatchOrRunTaxonomySyncFn: dispatchFn, onSuccess: async () => {}, onError: (err) => { caught = err; return reply.code(500).send({ success: false }); } }));
      return { reply, out, caught };
    };
    const boom = await run({ dispatchFn: async () => { throw new Error('dispatch exploded'); } });
    assert.equal(boom.caught?.message, 'dispatch exploded');
    const okAfterThrow = await run({ dispatchFn: async () => ({ status: 202, payload: { success: true, queued: true } }) });
    assert.deepEqual([okAfterThrow.reply.statusCode, okAfterThrow.reply.body.retry_after_seconds], [202, 5], 'throw must release() the slot; 202 carries retry_after_seconds >= 5');
    let unscopedCalls = 0;
    const unscoped = await run({ folderId: null, dispatchFn: async () => { unscopedCalls += 1; return { status: 202, payload: {} }; } });
    assert.deepEqual([unscoped.reply.statusCode, unscoped.reply.body.error, unscopedCalls], [409, 'OVERNIGHT_STAGE_ACTIVE', 0]);
    assert.ok(unscoped.reply.body.retry_after_seconds >= 1 && /overnight/i.test(unscoped.reply.body.message));
    const forced = await run({ folderId: null, body: { force: true }, dispatchFn: async () => { unscopedCalls += 1; return { status: 202, payload: {} }; } });
    assert.deepEqual([forced.reply.statusCode, unscopedCalls], [202, 1], 'force=true overrides the unscoped overnight block');
  });
});

describe('214.6 H7/I5 route-scoped SSR taxonomy_seed', () => {
  it('attaches a sparse seed only on /campaigns/:id/taxonomy (<= 3,584 B @ 18ws/35f) with 0 B delta elsewhere', async () => {
    const SCRIPT_OVERHEAD = bytesOf('\n  <script>window.__PAE_SSR_BOOTSTRAP__=;</script>');
    const inlineBytes = (p) => SCRIPT_OVERHEAD + bytesOf(serializeSafeJsonForInlineScript(p));
    const wsSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return Array.from({ length: 18 }, (_, i) => ({ id: i + 1, name: `Workspace Portfolio ${i + 1}`, slug: `ws-${i + 1}`, icon: 'briefcase', is_default: i === 0, campaign_count: 35 }));
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, min_repin_count: 1500, max_pin_age_days: 30, has_cookie: true, cookie_health: 'valid' }];
      return [];
    });
    const folders = Array.from({ length: 35 }, (_, i) => ({ id: i + 1, workspace_id: 1, name: `Campaign Niche Portfolio ${String(i + 1).padStart(2, '0')}`, color: '#334155', icon: 'folder', keyword_count: 10 + i, creator_count: 3, pin_graph_seeds_count: 2, effective_serp_top_n: 25, newborn_crawl_enabled: true }));
    const base = { id: 28, workspace_id: 1, name: 'Campaign Niche Portfolio 28', keyword_count: 24, creator_count: 8, pin_graph_seeds_count: 6, effective_serp_top_n: 25, newborn_crawl_enabled: true, header_counts: { unique_pins_count: 420, promoted_ads_count: 12, keyword_count: 24, taxonomy_terms_count: 67, discovered_creator_count: 8, domain_count: 19, pinned_domain_count: 4, newborn_inbox_count: 9, pin_graph_seeds_count: 6 } };
    const seeded = { ...base, active_pins_count: 311, vault_pins_count: 42, metadata: { taxonomy_sync_summary: { mapped: 57 } }, taxonomy_last_synced_at: '2026-12-24T03:00:00.000Z', taxonomy_refresh_days: 14, effective_taxonomy_scope_include_related: false };
    const boot = async (url, detail) => {
      invalidateWorkspaceCaches(null);
      return resolveAndAttachSsrBootstrap({ sql: wsSql, request: { url, params: { folderId: '28' }, headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }, authMode: 'api_key' }, routeKind: 'campaign_detail', listFolderSelectorsFn: async () => folders, getFolderFn: async () => detail });
    };
    const active = (p) => p.slices.folders.folders.find((f) => f.id === 28);

    const tax = await boot('/campaigns/28/taxonomy', seeded);
    assert.ok(inlineBytes(tax) <= 3584, `taxonomy route bootstrap ${inlineBytes(tax)} B must stay <= 3,584 B`);
    assert.deepEqual(active(tax).taxonomy_seed, { active_pins: 311, vault_pins: 42, mapped: 57, last_synced_at: '2026-12-24T03:00:00.000Z', refresh_days: 14, include_related: false });
    assert.equal(Object.keys(active(tax).header_counts).length, 9, 'header_counts must stay its canonical 9 keys');
    assert.equal(active(await boot('/campaigns/28/taxonomy?tab=top', { ...seeded, metadata: { taxonomy_sync_summary: { mapped: -3 } } })).taxonomy_seed.mapped, undefined, 'invalid mapped must be omitted');
    assert.equal(active(await boot('/campaigns/28/taxonomy', base)).taxonomy_seed, undefined, 'seed is omitted when no valid key exists');

    const plainSeeded = await boot('/campaigns/28', seeded);
    const plainBase = await boot('/campaigns/28', base);
    assert.equal('taxonomy_seed' in active(plainSeeded), false);
    assert.equal(inlineBytes(plainSeeded) - inlineBytes(plainBase), 0, '/campaigns/:id must carry 0 B taxonomy seed delta');
    assert.equal('taxonomy_seed' in active(await boot('/campaigns/28/keywords', seeded)), false);
  });
});

describe('214.7 RT-NEW-1 slim cached baseState, warm tree/unmapped pins & 96 MiB large-campaign fit', () => {
  it('omits baseRows, stores compact unmappedSlugs, serves warm tree/standalone/unmapped pins with 0 SQL, and caches large campaigns with 0 rejections', async () => {
    assert.equal(scopedTaxonomyCache.maxBytes, 96 * 1024 * 1024);
    invalidateFolderCache();
    const branchPins = [
      PIN(1, 'Sheet Pan Leaf', ['Sheet Pan Dinner']),
      PIN(2, 'Bento Lunch Pin', ['Bento Lunch']),
      PIN(3, 'Standalone Snack', ['Quick Snack']),
      PIN(4, 'Explicit Unmapped', ['Mystery Unmapped']),
      PIN(5, 'Pending Unmapped', ['Pending Ghost']),
      PIN(6, 'Parent Dinner Pin', ['Weeknight Pasta'])
    ];
    const taxRows = [
      { slug: 'sheet-pan-dinner', mapped: true, interest_id: '7011', canonical_url: 'https://www.pinterest.com/ideas/sheet-pan-dinner/7011/', search_volume: 120000, has_explicit_volume: true, breadcrumbs: ['Food', 'Dinner', 'Weeknight'], updated_at: '2026-12-20T00:00:00Z' },
      { slug: 'weeknight-pasta', mapped: true, interest_id: '7012', canonical_url: 'https://www.pinterest.com/ideas/weeknight-pasta/7012/', search_volume: 90000, has_explicit_volume: true, breadcrumbs: ['Food', 'Dinner'], updated_at: '2026-12-20T00:00:00Z' },
      { slug: 'bento-lunch', mapped: true, interest_id: '7013', canonical_url: 'https://www.pinterest.com/ideas/bento-lunch/7013/', search_volume: 80000, has_explicit_volume: true, breadcrumbs: ['Food', 'Lunch'], updated_at: '2026-12-20T00:00:00Z' },
      { slug: 'quick-snack', mapped: true, interest_id: '7014', canonical_url: 'https://www.pinterest.com/ideas/quick-snack/7014/', search_volume: 50000, has_explicit_volume: true, breadcrumbs: [], updated_at: '2026-12-20T00:00:00Z' },
      { slug: 'mystery-unmapped', mapped: false, updated_at: '2026-12-20T00:00:00Z' }
    ];
    const captured = [];
    const sql = createMockSql((q, vals) => {
      captured.push({ q, vals });
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: { taxonomy_refresh_days: 7 } }];
      if (/AS row_kind/i.test(q)) return [{ ...COUNTS_ROW, all_count: branchPins.length, active_serp_count: branchPins.length }, ...branchPins];
      if (/FROM pinterest_interest_taxonomy pit/i.test(q)) return taxRows;
      return [];
    });

    await getScopedTaxonomyIntelligence(sql, campOpts({ refresh: true }));
    const baseKey = buildScopedBaseCacheKey({ scope: 'campaign', wid: 1, fid: 12, kid: null, cleanSurface: 'all', includeRelated: true });
    const cachedBase = scopedTaxonomyCache.get(baseKey);
    assert.ok(cachedBase && !('baseRows' in cachedBase), 'RT-NEW-1: cached baseState must omit redundant baseRows');
    assert.ok(Array.isArray(cachedBase.unmappedSlugs), 'RT-NEW-1: cached baseState must keep compact unmappedSlugs');
    assert.deepEqual([...cachedBase.unmappedSlugs].sort(), ['mystery-unmapped', 'pending-ghost']);

    const pinIds = (res) => res.pins.map((p) => Number(p.pin_id) - 910000000000).sort((a, b) => a - b);
    const warmChecks = [
      ['unmapped mode', { mode: 'unmapped' }, [4, 5], 'unmapped'],
      ['unmapped tree', { tree: '__unmapped_emerging__' }, [4, 5], 'unmapped'],
      ['exact leaf branch', { tree: 'Food > Dinner > Weeknight' }, [1], 'tree'],
      ['parent prefix branch', { tree: 'Food > Dinner' }, [1, 6], 'tree'],
      ['root prefix branch', { tree: 'Food' }, [1, 2, 6], 'tree'],
      ['standalone tree key', { tree: STANDALONE_TREE_KEY }, [3], 'tree'],
      ['standalone bool flag', { standalone: true }, [3], 'tree']
    ];
    for (const [label, opts, expectedIds, expectedMode] of warmChecks) {
      const before = captured.length;
      const r = await getScopedTaxonomyPins(sql, campOpts({ ...opts, limit: 50 }));
      const extraQueries = captured.slice(before).filter((c) => !/FROM keyword_folders|FROM workspace_settings/i.test(c.q));
      assert.equal(extraQueries.length, 0, `${label}: warm cachedBase must serve pins with 0 pin/taxonomy SQL`);
      assert.deepEqual([r.mode, r.total, pinIds(r)], [expectedMode, expectedIds.length, expectedIds], label);
    }

    // Realistic large campaign state (2,500 pins x 9 tags, 3,200 unique slugs) must fit in 96 MiB with 0 rejections
    const prevRejections = scopedTaxonomyCache.oversizedRejections;
    const largePins = Array.from({ length: 2500 }, (_, i) => PIN(
      10000 + i,
      `High Protein Meal Prep Idea ${i} For Busy Weeknights`,
      Array.from({ length: 9 }, (_, k) => `Protein Niche Interest ${(i * 5 + k) % 3200}`),
      { save_count: 500 + (i % 900), daily_save_velocity: (i % 25) + 1 }
    ));
    const largeSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 77, workspace_id: 1, name: 'Large Campaign', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: { taxonomy_refresh_days: 7 } }];
      if (/AS row_kind/i.test(q)) return [{ ...COUNTS_ROW, all_count: largePins.length, active_serp_count: largePins.length }, ...largePins];
      if (/FROM pinterest_interest_taxonomy pit/i.test(q)) {
        return Array.from({ length: 600 }, (_, i) => ({
          slug: `protein-niche-interest-${i}`, mapped: true, interest_id: String(80000 + i),
          canonical_url: `https://www.pinterest.com/ideas/protein-niche-interest-${i}/${80000 + i}/`,
          search_volume: 10000 + i * 100, has_explicit_volume: true, breadcrumbs: ['Food', `Group ${i % 12}`, `Sub ${i % 40}`], updated_at: '2026-12-20T00:00:00Z'
        }));
      }
      return [];
    });
    try {
      await getScopedTaxonomyIntelligence(largeSql, campOpts({ folderId: 77, refresh: true }));
      const largeKey = buildScopedBaseCacheKey({ scope: 'campaign', wid: 1, fid: 77, kid: null, cleanSurface: 'all', includeRelated: true });
      const largeCached = scopedTaxonomyCache.get(largeKey);
      assert.ok(largeCached && !('baseRows' in largeCached) && Array.isArray(largeCached.unmappedSlugs));
      assert.equal(scopedTaxonomyCache.oversizedRejections, prevRejections);
      assert.equal(scopedTaxonomyCache.oversizedRejections, 0);
      assert.equal(getWorkspaceCacheRegistryStats().caches.scopedTaxonomyCache.oversized_rejections, 0);
      assert.ok(scopedTaxonomyCache.currentBytes > 0 && scopedTaxonomyCache.currentBytes < scopedTaxonomyCache.maxBytes);
    } finally {
      invalidateFolderCache(77, 1);
    }
  });
});

describe('214.8 RT-4 cold non-all campaign_total_unique_slugs & immutable warm refresh', () => {
  it('preserves formattedFolder.taxonomy_terms_count on cold non-all surfaces and refreshes dynamically from cached all without mutating baseState', async () => {
    invalidateFolderCache();
    const captured = [];
    const sql = createMockSql((q) => {
      captured.push(q);
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Gingerbread', metadata: { taxonomy_sync_summary: { total: 13231 } } }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: { taxonomy_refresh_days: 7 } }];
      if (/AS row_kind/i.test(q)) return [{ ...COUNTS_ROW, all_count: 2, active_serp_count: 2, newborn_count: 2 }, UNIVERSE_PINS[0], UNIVERSE_PINS[2]];
      return [];
    });

    const coldActive = await getScopedTaxonomyIntelligence(sql, campOpts({ surface: 'active_serp' }));
    assert.deepEqual([coldActive.telemetry.total_unique_slugs, coldActive.telemetry.campaign_total_unique_slugs], [3, 13231]);
    const coldNewborn = await getScopedTaxonomyIntelligence(sql, campOpts({ surface: 'newborn' }));
    assert.deepEqual([coldNewborn.telemetry.total_unique_slugs, coldNewborn.telemetry.campaign_total_unique_slugs], [3, 13231]);

    const activeKey = buildScopedBaseCacheKey({ scope: 'campaign', wid: 1, fid: 12, kid: null, cleanSurface: 'active_serp', includeRelated: true });
    const newbornKey = buildScopedBaseCacheKey({ scope: 'campaign', wid: 1, fid: 12, kid: null, cleanSurface: 'newborn', includeRelated: true });
    const allKey = buildScopedBaseCacheKey({ scope: 'campaign', wid: 1, fid: 12, kid: null, cleanSurface: 'all', includeRelated: true });
    const [cachedActive, cachedNewborn] = [scopedTaxonomyCache.get(activeKey), scopedTaxonomyCache.get(newbornKey)];
    assert.deepEqual([cachedActive.telemetry.campaign_total_unique_slugs, cachedNewborn.telemetry.campaign_total_unique_slugs], [13231, 13231]);
    Object.freeze(cachedActive.telemetry);
    Object.freeze(cachedNewborn.telemetry);

    scopedTaxonomyCache.set(allKey, { telemetry: { campaign_total_unique_slugs: 13500 } });
    const beforeWarm = captured.length;
    const warmActive = await getScopedTaxonomyIntelligence(sql, campOpts({ surface: 'active_serp' }));
    const warmNewborn = await getScopedTaxonomyIntelligence(sql, campOpts({ surface: 'newborn' }));
    assert.equal(captured.slice(beforeWarm).some((q) => /AS row_kind/i.test(q)), false, 'warm reads must not re-query universe');
    assert.deepEqual([warmActive.telemetry.campaign_total_unique_slugs, warmNewborn.telemetry.campaign_total_unique_slugs], [13500, 13500]);
    assert.deepEqual([cachedActive.telemetry.campaign_total_unique_slugs, cachedNewborn.telemetry.campaign_total_unique_slugs], [13231, 13231]);
    assert.ok(warmActive.telemetry !== cachedActive.telemetry && warmNewborn.telemetry !== cachedNewborn.telemetry);
  });
});
