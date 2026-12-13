/**
 * tests/helpers/phase4-keywords-studio-tests.mjs
 *
 * PAE V6 Phase 4 Pillar 4-1 Behavioral Verification Helper for Keyword Studio (`/keywords`).
 * Zero filesystem reads (`node:fs` strictly absent), strictly < 498 LOC.
 */

import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { instantiateStudioWithShell } from './ui-shell-alpine-audit.mjs';

export const okJson = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

export function createPhase4KeywordsRig({ fetchImpl = null, pathname = '/keywords', search = '' } = {}) {
  return instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('keywords').code,
    factoryExpr: 'keywordStudio()',
    pathname,
    search,
    fetchImpl: fetchImpl || (async () => okJson({ success: true, folders: [], keywords: [] }))
  });
}

export function runBoundedPaginationTests() {
  const kw = createPhase4KeywordsRig().appInstance;

  // Overview table pagination (140 keywords)
  kw.keywords = Array.from({ length: 140 }, (_, i) => ({
    id: i + 1,
    keyword: `keyword ${String(i + 1).padStart(3, '0')}`,
    active_pins_count: 140 - i,
    displaced_pins_count: 0,
    is_active: true
  }));

  for (const [rawSize, expected] of [
    [10, 10], ['10', 10], [25, 25], ['25', 25], [50, 50], ['50', 50], [100, 100], ['100', 100],
    ['all', 25], ['ALL', 25], [0, 25], ['0', 25], [-5, 25], ['', 25], [NaN, 25], [Infinity, 25],
    [5, 10], [150, 100], [9999, 100], ['9999', 100]
  ]) {
    kw.dashboardPageSize = rawSize;
    kw.dashboardPage = 1;
    assert.equal(kw.effectiveDashboardPageSize, expected, `dashboardPageSize=${String(rawSize)} must resolve to ${expected}`);
    assert.equal(kw.paginatedDashboardKeywords.length, expected);
    assert.equal(kw.dashboardTotalPages, Math.ceil(140 / expected));
    assert.equal(kw.dashboardRangeStart, 1);
    assert.equal(kw.dashboardRangeEnd, expected);
  }

  kw.dashboardPageSize = 100;
  kw.dashboardPage = 2;
  assert.deepEqual([kw.effectiveDashboardPage, kw.dashboardRangeStart, kw.dashboardRangeEnd, kw.paginatedDashboardKeywords.length], [2, 101, 140, 40]);

  // SERP matrix pagination (135 pins)
  kw.selectedKeywordDetails = {
    current_pins: Array.from({ length: 135 }, (_, i) => ({
      pin_id: String(700000000001 + i),
      rank_position: i + 1,
      title: `SERP Pin ${i + 1}`
    }))
  };
  kw.rebuildPinCaches();

  for (const [rawSize, expected] of [
    [10, 10], ['10', 10], [25, 25], [50, 50], [100, 100],
    ['all', 25], [0, 25], [-1, 25], [NaN, 25], [Infinity, 25],
    [3, 10], [500, 100], [9999, 100]
  ]) {
    kw.pinPageSize = rawSize;
    kw.pinPage = 1;
    assert.equal(kw.effectivePinPageSize, expected, `pinPageSize=${String(rawSize)} must resolve to ${expected}`);
    assert.equal(kw.paginatedPins.length, expected);
    assert.equal(kw.pinTotalPages, Math.ceil(135 / expected));
    assert.equal(kw.pinRangeStart, 1);
    assert.equal(kw.pinRangeEnd, expected);
  }

  kw.pinPageSize = 50;
  kw.pinPage = 3;
  assert.deepEqual([kw.effectivePinPage, kw.pinRangeStart, kw.pinRangeEnd, kw.paginatedPins.length, kw.getPinGlobalIndex(0)], [3, 101, 135, 35, 100]);
}

export function runUncappedTagsAndDominanceTests() {
  const kw = createPhase4KeywordsRig().appInstance;

  // 115 raw visual annotations -> capped cleanly at 100 (never sliced at 14!)
  const tags115 = Array.from({ length: 115 }, (_, i) => `SignalTag${String(i + 1).padStart(3, '0')}`);
  const pins = Array.from({ length: 15 }, (_, i) => ({
    pin_id: String(800000000001 + i),
    rank_position: i + 1,
    save_count: 1000 - (i * 20),
    repin_count: 50,
    domain: `brand${String(i + 1).padStart(2, '0')}.example`,
    destination_url: `https://brand${String(i + 1).padStart(2, '0')}.example/post-${i + 1}`,
    has_domain_dossier: i % 2 === 0,
    creator_username: i < 12 ? `creator_${String(i + 1).padStart(2, '0')}` : 'creator_01',
    visual_annotations: i === 0 ? tags115 : [`SignalTag001`, `SignalTag100`, `ExtraTag${i}`]
  }));

  kw.selectedKeywordDetails = { current_pins: pins };
  kw.rebuildPinCaches();

  const firstCached = kw.allCombinedPins[0];
  assert.equal(Object.isFrozen(firstCached), true, 'Cached pin record must be shallow-frozen');
  assert.equal(Object.isFrozen(firstCached._cachedVisualTags), true, 'Precomputed _cachedVisualTags must be frozen');
  assert.equal(Object.isFrozen(firstCached._cachedVisualTagsSlice), true, 'Precomputed _cachedVisualTagsSlice must be frozen');
  assert.equal(firstCached._cachedVisualTags.length, 100, 'Must preserve up to 100 visual tags per pin');
  assert.equal(firstCached._hasVisualTags, true);
  assert.deepEqual(Array.from(firstCached._cachedVisualTagsSlice), ['SignalTag001']);
  assert.equal(firstCached._extraTagsCount, 99);

  // SERP Intelligence visual signals must honor tag #15..#100 (no artificial 14-tag cap!)
  const intel = kw.serpIntelV6;
  const sig15 = intel.signals.find((s) => s.tag === 'SignalTag015');
  const sig100 = intel.signals.find((s) => s.tag === 'SignalTag100');
  const sig101 = intel.signals.find((s) => s.tag === 'SignalTag101');
  assert.ok(sig15 && sig15.count === 1, 'Tag #15 must be included in SERP visual signal aggregation');
  assert.ok(sig100 && sig100.count === 15, 'Tag #100 must be aggregated across all 15 pins');
  assert.equal(sig101, undefined, 'Tags beyond 100 per pin must be cleanly capped at 100');

  // Annotation popover must expose remaining 99 tags
  kw.openAnnotationPopover(firstCached);
  assert.equal(kw.annotationPopover.tags.length, 99);
  assert.equal(kw.annotationPopover.tags[98], 'SignalTag100');
  kw.closeAnnotationPopover();

  // Uncapped Domain & Creator Dominance lists (all 15 domains & all 12 creators, not sliced to 6)
  assert.equal(intel.dominance.uniqueDomains, 15);
  assert.equal(intel.dominance.topDomains.length, 15, 'topDomains must NOT be artificially sliced to 6');
  assert.equal(intel.dominance.allDomains.length, 15);
  assert.equal(Object.isFrozen(intel.dominance.topDomains), true);
  assert.equal(intel.dominance.uniqueCreators, 12);
  assert.equal(intel.dominance.topCreators.length, 12, 'topCreators must NOT be artificially sliced to 6');
  assert.equal(intel.dominance.topCreators[0].key, 'creator_01');
  assert.equal(intel.dominance.topCreators[0].pinCount, 4);
  assert.equal(Object.isFrozen(intel.dominance.topCreators), true);
}

export async function runStrictFreezeAndOptimisticUpdateTests() {
  const reqs = [];
  const rig = createPhase4KeywordsRig({
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      reqs.push({ url: u, method });
      if (u.startsWith('/api/keywords?')) {
        return okJson({
          success: true,
          keywords: [
            { id: 10, keyword: 'autumn soup', is_active: true, active_pins_count: 20, displaced_pins_count: 5 },
            { id: 11, keyword: 'winter stew', is_active: false, active_pins_count: 10, displaced_pins_count: 0 }
          ]
        });
      }
      if (u.startsWith('/api/keywords/status') && method === 'POST') return okJson({ success: true });
      if (u.startsWith('/api/folders?lite=true')) return okJson({ folders: [{ id: 4, name: 'Recipes' }] });
      if (u.startsWith('/api/folders/by-keyword')) return okJson({ folders: [{ id: 4, name: 'Recipes' }] });
      if (u.startsWith('/api/keywords/serp-compare')) {
        return okJson({
          success: true,
          keyword: { id: 10, keyword: 'autumn soup', is_active: true },
          current_pins: [
            { pin_id: '900111222333', rank_position: 1, title: 'Soup Pin', visual_annotations: ['Soup', 'Autumn', 'Cozy'], destination_url: 'https://soup.example/a' }
          ],
          unresolved_guest_pins: [{ image_signature: 'sig_abc', title: 'Guest Soup', guest_rank_position: 4 }],
          dropped_out_pins: [{ pin_id: '900111222444', last_known_rank: 12, title: 'Vault Pin', visual_annotations: ['VaultTag'] }],
          promoted_pins: [{ ad_identity_key: 'ad-1', title: 'Sponsored Soup', is_active_latest: true }],
          newborn_pins: [{ pin_id: '900111222555', title: 'Fresh Soup Pin', stage: 'discovered', is_watchlisted: false, visual_annotations: ['FreshTag'] }]
        });
      }
      if (u.startsWith('/api/pins/900111222333')) {
        return okJson({
          success: true,
          pin_id: '900111222333',
          creative: { title: 'Soup Pin', destination_url: 'https://soup.example/a', url_global_saves: null, alt_text: 'Warm soup bowl', description: 'Warm soup bowl' },
          domain_summary: { is_linkless: false, display_label: 'soup.example' },
          trajectory: { daily_rows: [{ snapshot_date: '2026-12-01', save_count: 10, repin_count: 2 }] }
        });
      }
      if (u.startsWith('/api/urls/global-saves')) return okJson({ success: true, global_saves: 4567 });
      if (u.startsWith('/api/watchlist')) return okJson({ success: true });
      if (u.startsWith('/api/newborn/candidates/stage')) return okJson({ success: true });
      if (u.startsWith('/api/keywords/visual-search')) return okJson({ success: true, matches: [{ pin_id: '900111222999', title: 'Clone' }] });
      if (u.startsWith('/api/keywords/trends')) return okJson({ success: true, data: {} });
      return okJson({ success: true });
    }
  });

  const kw = rig.appInstance;
  await kw.fetchKeywords(true);
  await kw.fetchFolders();
  assert.equal(Object.isFrozen(kw.keywords), true, 'keywords array must be frozen');
  assert.equal(Object.isFrozen(kw.keywords[0]), true, 'keyword rows must be shallow-frozen');
  assert.equal(Object.isFrozen(kw.folders), true, 'folders array must be frozen');
  assert.equal(Object.isFrozen(kw.folders[0]), true, 'folder rows must be shallow-frozen');

  // 1. Keyword status toggle on FROZEN row -> no strict-mode TypeError, immutable array replacement + re-freeze
  const frozenKwBefore = kw.keywords[0];
  assert.throws(() => { frozenKwBefore.is_active = false; }, TypeError, 'Strict-mode direct write to frozen row must throw TypeError');
  await kw.toggleKeywordStatus(frozenKwBefore);
  assert.equal(frozenKwBefore.is_active, true, 'Original frozen keyword object stays immutable');
  assert.equal(kw.keywords[0].is_active, false, 'Replacement row in keywords reflects toggled status');
  assert.equal(Object.isFrozen(kw.keywords), true);
  assert.equal(Object.isFrozen(kw.keywords[0]), true);

  // 1b. Keyword status toggle on UNFROZEN row passed directly by unit tests -> retains in-place reference parity
  const unfrozenKw = { id: 10, keyword: 'autumn soup', is_active: false };
  await kw.toggleKeywordStatus(unfrozenKw);
  assert.equal(unfrozenKw.is_active, true, 'Unfrozen row passed directly must still mutate in-place for unit-test reference parity');
  assert.equal(kw.keywords[0].is_active, true, 'Frozen table dataset must also sync via immutable replacement');

  // 2. Select keyword -> all read-only table datasets frozen with precomputed visual tags
  await kw.selectKeyword(kw.keywords[0], false);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(Object.isFrozen(kw.selectedKeywordDetails.current_pins), true);
  assert.equal(Object.isFrozen(kw.selectedKeywordDetails.current_pins[0]), true);
  assert.equal(kw.selectedKeywordDetails.current_pins[0]._hasVisualTags, true);
  assert.deepEqual(Array.from(kw.selectedKeywordDetails.current_pins[0]._cachedVisualTagsSlice), ['Soup']);
  assert.equal(kw.selectedKeywordDetails.current_pins[0]._extraTagsCount, 2);
  assert.equal(Object.isFrozen(kw.selectedKeywordDetails.unresolved_guest_pins), true);
  assert.equal(Object.isFrozen(kw.displacedPins), true);
  assert.equal(Object.isFrozen(kw.displacedPins[0]), true);
  assert.equal(Object.isFrozen(kw.promotedPins), true);
  assert.equal(Object.isFrozen(kw.newbornPins), true);
  assert.equal(Object.isFrozen(kw.newbornPins[0]), true);
  assert.equal(Object.isFrozen(kw.allCombinedPins), true);
  assert.equal(Object.isFrozen(kw.allCombinedPins[0]), true);
  assert.equal(Object.isFrozen(kw.currentKeywordFolders), true);

  // 3. Global URL save hydration on FROZEN activeInspectorPin (from frozen filteredPins) -> zero TypeError!
  const frozenPinBefore = kw.filteredPins[0];
  assert.equal(Object.isFrozen(frozenPinBefore), true);
  await kw.openPinInspector(frozenPinBefore);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(kw.dossierData.creative.url_global_saves, 4567);
  assert.equal(kw.activeInspectorPin.url_global_saves, 4567, 'Frozen activeInspectorPin must be replaced with cloned hydrated row');
  assert.equal(Object.isFrozen(kw.activeInspectorPin), true);
  assert.equal(frozenPinBefore.url_global_saves, undefined, 'Original frozen pin row remains untouched');
  assert.equal(kw.allCombinedPins.find((p) => p.pin_id === '900111222333')?.url_global_saves, 4567, 'Cached pin array must reflect hydrated url_global_saves');
  assert.equal(Object.isFrozen(kw.allCombinedPins), true);

  // 3b. Global URL save hydration on UNFROZEN activeInspectorPin -> preserves direct reference mutation
  const rawPin = { pin_id: '900111222333', title: 'Direct Pin' };
  kw.activeInspectorPin = rawPin;
  await kw.hydratePinUrlGlobalSaves('https://soup.example/a', '900111222333');
  assert.equal(rawPin.url_global_saves, 4567, 'Unfrozen activeInspectorPin must retain in-place update for isolated unit tests');

  // 4. Watchlist toggle & newborn stage track on FROZEN + UNFROZEN rows
  const frozenNbBefore = kw.newbornPins[0];
  await kw.toggleNewbornWatchlist(frozenNbBefore);
  assert.equal(frozenNbBefore.is_watchlisted, false);
  assert.equal(kw.newbornPins[0].is_watchlisted, true);
  assert.equal(Object.isFrozen(kw.newbornPins), true);
  assert.equal(Object.isFrozen(kw.newbornPins[0]), true);

  const rawNb = { pin_id: '900111222555', title: 'Fresh Soup Pin', is_watchlisted: true };
  await kw.toggleNewbornWatchlist(rawNb);
  assert.equal(rawNb.is_watchlisted, false, 'Unfrozen newborn row passed directly must mutate in-place');
  assert.equal(kw.newbornPins[0].is_watchlisted, false);

  await kw.trackNewbornPin(kw.newbornPins[0]);
  assert.equal(kw.newbornPins[0].stage, 'watchlist');
  assert.equal(Object.isFrozen(kw.newbornPins[0]), true);

  // 5. Visual lens matches frozen
  await kw.openVisualLens(kw.filteredPins[0]);
  assert.equal(Object.isFrozen(kw.visualLensResults), true);
  assert.equal(Object.isFrozen(kw.visualLensResults[0]), true);
}
