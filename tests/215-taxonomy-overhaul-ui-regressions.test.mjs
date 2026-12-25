/**
 * tests/215-taxonomy-overhaul-ui-regressions.test.mjs
 *
 * Taxonomy Studio overhaul — offline UI mixin & SSR template behavioral suite (0 node:fs, 0 network):
 * - B.2 / N2 / H7: full-width col-span-12 <-> 7/5 toggle, Close x, shimmer skeletons on initial load, SSR seed.
 * - N3 / N4 / N1 / H11: refresh clears payloads+pins & reloads inspector; clear-inspector aborts + fences late pins;
 *   modifier-mode inspect query parity; header Refresh passes refresh: true.
 * - B.3 / H12 / H13: selective tuple chips + `+ Track All (N)` posts only untracked terms as an array;
 *   Top Interests sort & disabled `Tracked ✓` badge; single campaign CTA vs keyword campaign picker.
 * - B.4 / H18: real `pin_age_days` pill + matched-first 1-tag default + `See More (+N)` / `Show less` toggle.
 * - H15 / H9 / H14: `Related Pins` disabled when excluded + toggle mutex + rollback; Day-1 banner & auto-sort;
 *   sync cooldown button & 409/429 handling.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { okJson } from './helpers/mock-harness.mjs';
import { assertRigAlpineBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const makeRig = (studio, factoryExpr, pathname, fetchImpl = null) => instantiateStudioWithShell({
  shellCode: PAE_SHELL_TEXT,
  cmdCode: getClientJsAsset('command-palette').code,
  studioCode: getClientJsAsset(studio).code,
  factoryExpr,
  pathname,
  ...(fetchImpl ? { fetchImpl } : {})
});

const baseTaxonomyPayload = (o = {}) => ({
  success: true, folder_id: 12, surface: 'all', include_related: true,
  surface_counts: { all: 18, active_serp: 10, displaced_vault: 3, newborn: 2, related: 3 },
  telemetry: { total_pins: 18, total_unique_slugs: 4, mapped_count: 3, unmapped_count: 1, pending_count: 0, due_count: 0, coverage_pct: 75, mapped_pct: 75, velocity_ready_pins: 12, execution_mode: 'fleet', zero_annotation_pins_count: 0 },
  category_capsules: [{ path: 'Food', name: 'Food', pin_count: 10, share_pct: 55.5, velocity_sum: 42, kind: 'branch' }],
  tabs: {
    hierarchy_tree: { roots: [{ path: 'Food', name: 'Food', depth: 0, term_count: 3, mapped_count: 3, pin_count: 10, share_pct: 55.5, velocity_sum: 42, children: [] }], standalone: null },
    top_interests: [
      { slug: 'bento-lunch', label: 'Bento Lunch', track_term: 'bento lunch', branch: 'Food > Lunch', pin_count: 5, share_pct: 27.8, daily_save_velocity: 22, search_volume: 450000, freshness: 'fresh', is_tracked: true },
      { slug: 'sheet-pan-dinner', label: 'Sheet Pan Dinner', track_term: 'sheet pan dinner', branch: 'Food > Dinner', pin_count: 4, share_pct: 22.2, daily_save_velocity: 18, search_volume: 210000, freshness: 'fresh' },
      { slug: 'easy-sheet-pan', label: 'Easy Sheet Pan', track_term: 'easy sheet pan', branch: 'Food > Dinner', pin_count: 3, share_pct: 16.7, daily_save_velocity: 14, search_volume: 120000, freshness: 'fresh', match_mode: 'modifier' }
    ],
    pairs_triplets: {
      active_mode: 'pairs',
      pairs: [{ key: 'pair:bento-lunch||sheet-pan-dinner', label: 'Bento Lunch + Sheet Pan Dinner', slugs: ['bento-lunch', 'sheet-pan-dinner'], tuple_size: 2, branch: 'Food', pin_count: 4, daily_save_velocity: 30, velocity_avg: 7.5, total_saves: 1200, avg_saves: 300, lift: 2.1, anchor_volume: 450000, anchor_volume_source: 'constituent', anchor_volume_label: 'Bento Lunch', domain_count: 3, kw_count: 2 }],
      triplets: [{ key: 'tri:bento-lunch||sheet-pan-dinner||meal-prep', label: 'Bento Lunch + Sheet Pan Dinner + Meal Prep', slugs: ['bento-lunch', 'sheet-pan-dinner', 'meal-prep'], tuple_size: 3, branch: 'Food', pin_count: 2, daily_save_velocity: 20, total_saves: 800, lift: 2.4, anchor_volume: 450000, anchor_volume_source: 'direct', domain_count: 2, kw_count: 1 }],
      pairs_total: 1, triplets_total: 1
    },
    pagination: { top_interests: { total: 3, page: 1, limit: 25, total_pages: 1, sort: 'velocity' }, pairs: { total: 1, page: 1, limit: 25, total_pages: 1, sort: 'velocity' }, triplets: { total: 1, page: 1, limit: 25, total_pages: 1, sort: 'velocity' } }
  },
  ...o
});

const settle = () => new Promise((r) => setTimeout(r, 10));
const plain = (v) => JSON.parse(JSON.stringify(v));

describe('215.1 B.2 full-width 12 <-> 7/5 toggle, N2 skeleton, SSR seed & Alpine binding parity', () => {
  it('renders adaptive grid, Close x, 8-row skeletons, H11 header refresh, and boots cleanly in campaign & keyword studios', async () => {
    const campHtml = getCampaignFoldersPageHtml('12', 'taxonomy');
    const kwHtml = getKeywordsPageHtml();
    for (const [label, html] of [['campaign', campHtml], ['keyword', kwHtml]]) {
      assert.ok(html.includes(":class=\"taxStudioInspector.active ? 'lg:col-span-7' : 'lg:col-span-12'\""), `${label}: adaptive 12 <-> 7 toggle`);
      assert.ok(html.includes('x-show="taxStudioInspector.active"') && html.includes('lg:col-span-5'), `${label}: conditional 5-col inspector`);
      assert.ok(html.includes('Click any row or capsule to inspect pins'), `${label}: idle inspect hint`);
      assert.ok(html.includes('Close &times;') && html.includes('@click="taxStudioClearInspector()"'), `${label}: Close x button`);
      assert.equal((html.match(/taxStudioLoading && !taxStudioLoaded \? 8 : 0/g) || []).length, 2, `${label}: 8-row shimmer skeletons in pairs and top`);
      assert.ok(html.includes('!taxStudioLoading && taxStudioLoaded && taxStudioActiveTuples.length === 0') && html.includes('!taxStudioLoading && taxStudioLoaded && taxStudioFilteredTop.length === 0'), `${label}: N2 empty states gated on taxStudioLoaded`);
      assert.equal(html.includes('max-h-20 overflow-y-auto'), false, `${label}: B.4 pin annotations must not use a scroll trap`);
    }
    assert.ok(campHtml.includes('fetchCampaignTaxonomy({ resetPage: false, refresh: true })'), 'H11: campaign header Refresh passes refresh: true');
    assert.ok(campHtml.includes('+ Track in Campaign') && !campHtml.includes('taxStudioTargetFolderId'), 'B.3: campaign studio has single CTA without redundant campaign picker');
    assert.ok(kwHtml.includes('+ Add to Campaign') && kwHtml.includes('taxStudioTargetFolderId'), 'B.3: keyword studio preserves campaign picker');

    const campRig = makeRig('folders', "foldersApp('12', 'taxonomy')", '/campaigns/12/taxonomy');
    const kwRig = makeRig('keywords', 'keywordStudio()', '/keywords');
    assertRigAlpineBindings(campRig, campHtml, 'taxonomy-overhaul-camp');
    assertRigAlpineBindings(kwRig, kwHtml, 'taxonomy-overhaul-kw');

    const vm = campRig.appInstance;
    assert.deepEqual([vm.taxStudioLoading, vm.taxStudioLoaded, vm.taxStudioInspector.active], [true, false, false], 'N2: taxonomy room starts loading=true, loaded=false, inspector closed');
    assert.equal(makeRig('folders', "foldersApp('12', 'crossover')", '/campaigns/12').appInstance.taxStudioLoading, false, 'non-taxonomy room starts taxStudioLoading=false');

    vm.taxStudioSeedFromFolder({
      id: 12, header_counts: { taxonomy_terms_count: 67 },
      taxonomy_seed: { active_pins: 311, vault_pins: 42, mapped: 57, last_synced_at: '2026-12-24T00:00:00Z', refresh_days: 14, include_related: false }
    });
    assert.deepEqual(
      [vm.taxStudioSurfaceCntText('all'), vm.taxStudioSurfaceCounts.active_serp, vm.taxStudioSurfaceCounts.displaced_vault, vm.taxStudioTelemetry.mapped_count, vm.taxStudioTelemetry.total_unique_slugs, vm.taxStudioIncludeRelated, vm.campTaxCadenceMode],
      ['—', 311, 42, 57, 67, false, '14'],
      'H7: SSR seed paints active/vault/mapped/cadence while keeping unseeded all surface as — during load'
    );
  });
});

describe('215.2 N3 refresh cache clear + inspector reload, N4 clear-inspector abort race & N1 modifier inspect', () => {
  it('reloads active inspector on refresh=true, aborts + fences stale in-flight pins on close, and sends mode=modifier', async () => {
    const calls = [];
    let pinBatch = 1;
    let deferredPins = null;
    const rig = makeRig('folders', "foldersApp('12', 'taxonomy')", '/campaigns/12/taxonomy', async (url, opts = {}) => {
      calls.push({ url: String(url), signal: opts.signal || null });
      if (String(url).includes('/taxonomy/pins')) {
        if (deferredPins) return deferredPins(opts.signal);
        return okJson({ success: true, total: 1, pins: [{ pin_id: `91000000000${pinBatch}`, title: `Pin Batch ${pinBatch}` }] });
      }
      return okJson(baseTaxonomyPayload());
    });
    const vm = rig.appInstance;
    vm.activeFolderId = 12;
    await vm.fetchCampaignTaxonomy({ resetPage: true });
    assert.deepEqual([vm.taxStudioLoaded, vm.taxStudioLoading], [true, false]);

    // N1: modifier row sends mode=modifier, annotation row sends mode=all
    vm.taxStudioInspectTerm(vm.taxStudioFilteredTop.find((r) => r.slug === 'easy-sheet-pan'));
    await settle();
    const modQs = new URL(calls.at(-1).url, 'http://localhost').searchParams;
    assert.deepEqual([modQs.get('mode'), modQs.get('tags'), vm.taxStudioInspector.active, vm.taxStudioPins[0].pin_id], ['modifier', 'easy-sheet-pan', true, '910000000001']);

    vm.taxStudioInspectTerm(vm.taxStudioFilteredTop.find((r) => r.slug === 'sheet-pan-dinner'));
    await settle();
    assert.equal(new URL(calls.at(-1).url, 'http://localhost').searchParams.get('mode'), 'all');

    // N3: refresh clears payloads + pins cache AND reloads active inspector
    pinBatch = 2;
    const beforeRefresh = calls.length;
    await vm.fetchCampaignTaxonomy({ resetPage: false, refresh: true });
    await settle();
    const refreshUrls = calls.slice(beforeRefresh).map((c) => c.url);
    assert.ok(refreshUrls.some((u) => /\/taxonomy\?/.test(u) && u.includes('refresh=true')), 'N3: refresh must bypass payload cache with refresh=true');
    assert.ok(refreshUrls.some((u) => u.includes('/taxonomy/pins?')), 'N3: refresh must clear pins cache and reload active inspector');
    assert.equal(vm.taxStudioPins[0].pin_id, '910000000002');

    // #36 cache-hit race: cached Term A -> slow uncached Term B -> back to cached Term A aborts B, clears loading & drops late B
    let resolveLate = null;
    let capturedSignal = null;
    deferredPins = (sig) => {
      capturedSignal = sig;
      return new Promise((resolve) => { resolveLate = resolve; });
    };
    const termA = vm.taxStudioFilteredTop.find((r) => r.slug === 'sheet-pan-dinner');
    const termB = vm.taxStudioFilteredTop.find((r) => r.slug === 'bento-lunch');
    vm.taxStudioInspectTerm(termB);
    await settle();
    assert.deepEqual([vm.taxStudioPinsLoading, capturedSignal?.aborted], [true, false]);
    const [sigB, resB] = [capturedSignal, resolveLate];
    vm.taxStudioInspectTerm(termA);
    assert.deepEqual([sigB?.aborted, vm.taxStudioPinsLoading, vm.taxStudioPins[0]?.pin_id], [true, false, '910000000002'], '#36: cache hit aborts in-flight pins & clears loading');
    resB(okJson({ success: true, total: 9, pins: [{ pin_id: '910000000888', title: 'Stale Term B' }] }));
    await settle();
    assert.deepEqual([vm.taxStudioPins[0]?.pin_id, vm.taxStudioPinsTotal, vm.taxStudioPinsLoading], ['910000000002', 1, false], '#36: late Term B response dropped');

    // N4: clear-inspector aborts in-flight fetch AND seq fence prevents late resolution from repopulating closed inspector
    vm.taxStudioInspectTerm(termB);
    await settle();
    assert.deepEqual([vm.taxStudioPinsLoading, capturedSignal?.aborted], [true, false]);
    vm.taxStudioClearInspector();
    assert.deepEqual([capturedSignal?.aborted, vm.taxStudioInspector.active, vm.taxStudioPinsLoading, vm.taxStudioPins.length], [true, false, false, 0], 'N4: close aborts request & clears state');

    resolveLate(okJson({ success: true, total: 9, pins: [{ pin_id: '910000000999', title: 'Stale Ghost' }] }));
    await settle();
    assert.deepEqual([vm.taxStudioInspector.active, vm.taxStudioPins.length, vm.taxStudioPinsTotal, vm.taxStudioPinsLoading], [false, 0, 0, false], 'N4: late pins response must never repopulate a closed inspector');
  });
});

describe('215.3 B.3 tuple chips + Track All (N) array intake & H13 Top Interests sort / Tracked state', () => {
  it('tracks individual chips or only remaining untracked tuple terms as an array, updates Tracked state, and sorts Top Interests', async () => {
    const reqs = [];
    const emitted = [];
    const rig = makeRig('folders', "foldersApp('12', 'taxonomy')", '/campaigns/12/taxonomy', async (url, opts = {}) => {
      reqs.push({ url: String(url), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (String(url).includes('/api/keywords/intake')) return okJson({ success: true, created_count: 1, linked_to_folder_count: 1 });
      if (String(url).includes('/taxonomy/pins')) return okJson({ success: true, total: 0, pins: [] });
      return okJson(baseTaxonomyPayload());
    });
    const vm = rig.appInstance;
    vm.activeFolderId = 12;
    rig.win.PAE.emitCampaignCountsUpdated = (ev) => emitted.push(ev);
    await vm.fetchCampaignTaxonomy({ resetPage: true });

    // H13: Top Interests scope unit copy, sort selector & Tracked ✓ state
    assert.equal(vm.taxStudioTopScopeText(), 'Unit: merged pin tags + keyword expansions across all surfaces');
    assert.equal(vm.taxStudioIsTermTracked(vm.taxStudioFilteredTop[0]), true);
    assert.equal(vm.taxStudioIsTermTracked(vm.taxStudioFilteredTop[1]), false);
    vm.taxStudioSetTab('top');
    await settle();
    vm.taxStudioSetTabSort('volume');
    await settle();
    const lastTaxUrl = reqs.filter((r) => /\/taxonomy\?/.test(r.url)).at(-1).url;
    assert.deepEqual([vm.taxStudioTabSort, new URL(lastTaxUrl, 'http://localhost').searchParams.get('tab_sort')], ['volume', 'volume']);

    // B.3: 3-tag triplet where 1 tag is already tracked -> `+ Track All (2)` sends ONLY the 2 untracked terms as an array
    const triplet = baseTaxonomyPayload().tabs.pairs_triplets.triplets[0];
    vm.taxStudioInspectTuple(triplet);
    await settle();
    assert.deepEqual(plain(vm.taxStudioInspectTerms), ['Bento Lunch', 'Sheet Pan Dinner', 'Meal Prep']);
    assert.deepEqual(plain(vm.taxStudioUntrackedInspectTerms), ['Sheet Pan Dinner', 'Meal Prep']);

    await vm.taxStudioTrackTerm(vm.taxStudioUntrackedInspectTerms);
    const intake = reqs.filter((r) => r.url.includes('/api/keywords/intake'));
    assert.equal(intake.length, 1);
    assert.deepEqual(intake[0].body, { keywords: ['Sheet Pan Dinner', 'Meal Prep'], folder_id: 12 }, 'B.3: Track All posts ONLY untracked terms as a single array');
    assert.deepEqual([vm.taxStudioUntrackedInspectTerms.length, vm.taxStudioIsTermTracked('Sheet Pan Dinner'), vm.taxStudioIsTermTracked('Meal Prep')], [0, true, true]);
    assert.equal(vm.taxStudioFilteredTop.find((r) => r.slug === 'sheet-pan-dinner')?.is_tracked, true, 'H13: Top Interests row flips to Tracked ✓ immediately');
    assert.equal(emitted.at(-1)?.folder_id, 12, 'B5: intake emits pae:campaign-counts-updated');

    // Tuple label containing `&` splits strictly on ` + ` (preserves "Mac & Cheese")
    vm.taxStudioInspectTuple({ key: 'pair:mac-cheese||pasta', label: 'Mac & Cheese + Pasta', slugs: ['mac-cheese', 'pasta'], tuple_size: 2 });
    await settle();
    assert.deepEqual(plain(vm.taxStudioInspectTerms), ['Mac & Cheese', 'Pasta']);

    // Re-triggering Track All when 0 untracked remain is a 0-HTTP no-op
    vm.taxStudioInspectTuple(triplet);
    await settle();
    await vm.taxStudioTrackTerm(vm.taxStudioUntrackedInspectTerms);
    assert.equal(reqs.filter((r) => r.url.includes('/api/keywords/intake')).length, 1);

    // Individual chip click posts a single-element array for that term
    await vm.taxStudioTrackTerm('Easy Sheet Pan');
    assert.deepEqual(reqs.filter((r) => r.url.includes('/api/keywords/intake')).at(-1).body, { keywords: ['Easy Sheet Pan'], folder_id: 12 });
  });
});

describe('215.4 B.4 Pin Card real age pill & matched-first 1-tag + See More / Show less', () => {
  it('formats pin_age_days + UTC month/year and promotes matching_tags to slot 0 with expandable tag toggle', () => {
    const vm = makeRig('folders', "foldersApp('12', 'taxonomy')", '/campaigns/12/taxonomy').appInstance;
    const pin = {
      pin_id: '910000000101', pin_age_days: 45, created_at_pinterest: '2026-11-10T08:00:00.000Z',
      matching_tags: ['sheet-pan-dinner'],
      visual_annotations: ['Alpha Tag', 'Beta Tag', 'Sheet Pan Dinner', 'Delta Tag', 'Epsilon', 'Zeta', 'Eta', 'Theta', 'Iota', 'Kappa']
    };
    const ageLabel = vm.taxStudioFormatPinAge(pin);
    assert.ok(ageLabel.startsWith('Age: ') && ageLabel.includes('Nov 2026'), `unexpected age label: ${ageLabel}`);
    assert.equal(vm.taxStudioPinCreatedTitle(pin), 'Created on Pinterest: 2026-11-10');
    assert.equal(vm.taxStudioFormatPinAge({ pin_age_days: null, created_at_pinterest: null }), '');

    const ordered = plain(vm.taxStudioOrderedPinTags(pin));
    assert.equal(ordered.length, 9, 'pin annotations stay capped at MAX_CANONICAL_ANNOTATIONS = 9');
    assert.deepEqual(ordered[0], { label: 'Sheet Pan Dinner', matched: true }, 'matched tag promoted to index 0 with original display casing');
    assert.equal(ordered.filter((t) => t.label === 'Sheet Pan Dinner').length, 1, 'matched tag deduplicated against visual_annotations');
    assert.deepEqual(plain(vm.taxStudioVisiblePinTags(pin)), [{ label: 'Sheet Pan Dinner', matched: true }], 'collapsed by default to 1 tag');
    assert.equal(vm.taxStudioPinTagsBtnText(pin), 'See More (+8)');

    vm.taxStudioTogglePinTags(pin.pin_id);
    assert.deepEqual([vm.taxStudioVisiblePinTags(pin).length, vm.taxStudioPinTagsBtnText(pin)], [9, 'Show less']);
    vm.taxStudioTogglePinTags(pin.pin_id);
    assert.deepEqual([vm.taxStudioVisiblePinTags(pin).length, vm.taxStudioPinTagsBtnText(pin)], [1, 'See More (+8)']);
  });
});

describe('215.5 H15 Related disabled + toggle mutex, H9 Day-1 banner & auto-sort, H14 sync cooldown', () => {
  it('disables Related surface when excluded, serializes toggle with mutex + rollback, and applies Day-1 auto-sort once', async () => {
    const reqs = [];
    let patchGate = null;
    let patchFail = false;
    let syncRes = { status: 202, body: { success: true, queued: true, retry_after_seconds: 12 } };
    const rig = makeRig('folders', "foldersApp('12', 'taxonomy')", '/campaigns/12/taxonomy', async (url, opts = {}) => {
      reqs.push({ url: String(url), method: opts.method || 'GET' });
      if (opts.method === 'PATCH') {
        if (patchGate) await patchGate;
        if (patchFail) return okJson({ success: false, message: 'boom' }, 500);
        return okJson({ success: true, folder: { id: 12, taxonomy_scope_include_related: false } });
      }
      if (String(url).includes('/taxonomy/sync')) return okJson(syncRes.body, syncRes.status);
      return okJson(baseTaxonomyPayload({ include_related: !String(url).includes('include_related=false') }));
    });
    const vm = rig.appInstance;
    vm.activeFolderId = 12;
    await vm.fetchCampaignTaxonomy({ resetPage: true });
    assert.equal(vm.taxStudioIsDay1Campaign, false);

    // H15: mutex drops concurrent double-click while PATCH is in flight; failure rolls back cleanly
    vm.taxStudioSurface = 'related';
    let releasePatch = null;
    patchGate = new Promise((r) => { releasePatch = r; });
    patchFail = true;
    const p1 = vm.taxStudioToggleIncludeRelated();
    const p2 = vm.taxStudioToggleIncludeRelated();
    assert.equal(vm.taxStudioSavingRelated, true);
    releasePatch();
    await Promise.all([p1, p2]);
    assert.equal(reqs.filter((r) => r.method === 'PATCH').length, 1, 'H15: mutex must allow only 1 PATCH while saving');
    assert.deepEqual([vm.taxStudioIncludeRelated, vm.taxStudioSurface, vm.taxStudioSavingRelated], [true, 'related', false], 'H15: failed PATCH rolls back include_related and surface');

    // Successful toggle OFF switches away from related -> all and locks out related tab
    patchGate = null;
    patchFail = false;
    await vm.taxStudioToggleIncludeRelated();
    assert.deepEqual([vm.taxStudioIncludeRelated, vm.taxStudioSurface, vm.taxStudioSurfaceCntText('related')], [false, 'all', 'Off']);
    const beforeDisabledClick = reqs.length;
    await vm.taxStudioSetSurface('related');
    assert.deepEqual([vm.taxStudioSurface, reqs.length], ['all', beforeDisabledClick], 'H15: clicking disabled Related tab is a 0-HTTP no-op');

    // H14: 202 shows Queued (Ns) & 409 shows Retry in Ns while blocking double-submits
    await vm.taxStudioTriggerSync(false);
    assert.deepEqual([vm.taxStudioSyncCooldownSec, vm.taxStudioSyncBtnText()], [12, 'Queued (12s)']);
    const syncCallsAfter202 = reqs.filter((r) => r.url.includes('/taxonomy/sync')).length;
    await vm.taxStudioTriggerSync(false);
    assert.equal(reqs.filter((r) => r.url.includes('/taxonomy/sync')).length, syncCallsAfter202, 'H14: active cooldown blocks repeat Sync Now');
    vm._taxStudioStopSyncCooldown();
    syncRes = { status: 409, body: { success: false, error: 'OVERNIGHT_STAGE_ACTIVE', retry_after_seconds: 25, message: 'Overnight running' } };
    await vm.taxStudioTriggerSync(false);
    assert.deepEqual([vm.taxStudioSyncCooldownSec, vm.taxStudioSyncBtnText()], [25, 'Retry in 25s']);
    vm._taxStudioStopSyncCooldown();

    // Preload seq fence & reset guard: surface change during pending preload drops stale preload
    let resolvePreload = null;
    const preRig = makeRig('folders', "foldersApp('12', 'taxonomy')", '/campaigns/12/taxonomy', async (url) => okJson(baseTaxonomyPayload({ surface: new URL(String(url), 'http://localhost').searchParams.get('surface') || 'all' })));
    const pvm = preRig.appInstance;
    pvm.activeFolderId = 12;
    pvm._consumePreload = () => new Promise((r) => { resolvePreload = r; });
    const bootP = pvm.taxStudioBootFromSsr();
    await pvm.taxStudioSetSurface('newborn');
    resolvePreload({ data: baseTaxonomyPayload({ surface: 'all' }) });
    await bootP;
    assert.equal(pvm.taxStudioSurface, 'newborn', 'stale SSR preload must never overwrite newer surface');
    const seqBeforeReset = pvm._taxStudioReqSeq;
    pvm._resetTaxStudioState();
    assert.deepEqual([pvm._taxStudioReqSeq > seqBeforeReset, pvm.taxStudioLoading], [true, false]);

    // H9: Day-1 campaign shows banner & auto-sorts pairs/top to pins and inspector to saves (once, no loop; null is not Day-1)
    const day1Reqs = [];
    const day1Rig = makeRig('folders', "foldersApp('12', 'taxonomy')", '/campaigns/12/taxonomy', async (url) => {
      day1Reqs.push(String(url));
      return okJson(baseTaxonomyPayload({ telemetry: { ...baseTaxonomyPayload().telemetry, total_pins: 18, velocity_ready_pins: 0 } }));
    });
    const dvm = day1Rig.appInstance;
    dvm.activeFolderId = 12;
    assert.equal(dvm.taxStudioApplyPayload(baseTaxonomyPayload({ telemetry: { ...baseTaxonomyPayload().telemetry, total_pins: 18, velocity_ready_pins: null } })), false, 'null velocity_ready_pins is not Day-1');
    await dvm.fetchCampaignTaxonomy({ resetPage: true });
    assert.deepEqual(
      [dvm.taxStudioIsDay1Campaign, dvm.taxStudioPairsSort, dvm.taxStudioTabSort, dvm.taxStudioPinsSort, day1Reqs.length],
      [true, 'pins', 'pins', 'saves', 2],
      'H9: Day-1 auto-switches sorts and performs exactly 1 silent reload with tab_sort=pins'
    );
    assert.equal(new URL(day1Reqs[1], 'http://localhost').searchParams.get('tab_sort'), 'pins');
    assert.equal(dvm.taxStudioApplyPayload(baseTaxonomyPayload({ telemetry: { ...baseTaxonomyPayload().telemetry, total_pins: 18, velocity_ready_pins: 0 } })), false, 'H9: Day-1 auto-sort does not loop');
  });
});

describe('215.6 RT-6 keyword dropdown precedence & tuple CTA parity', () => {
  it('prefers taxStudioTargetFolderId over activeFolderId in keyword context, ignores stale target in campaign context, and renders tuple + Add to Campaign only on keywords page', async () => {
    const [kwHtml, campHtml] = [getKeywordsPageHtml(), getCampaignFoldersPageHtml('12', 'taxonomy')];
    const tupleStart = kwHtml.indexOf('x-show="taxStudioInspectTerms.length > 1"');
    const singleStart = kwHtml.indexOf('x-show="taxStudioInspectTerms.length === 1"', tupleStart);
    const tupleBlock = kwHtml.slice(tupleStart, singleStart);
    assert.ok(tupleStart > 0 && singleStart > tupleStart && tupleBlock.includes('x-model="taxStudioTargetFolderId"'), 'RT-6: tuple block includes target dropdown');
    assert.ok(tupleBlock.includes('taxStudioAddToCampaign(taxStudioInspectTerms)') && tupleBlock.includes('+ Add to Campaign'), 'RT-6: tuple block includes + Add to Campaign CTA');
    assert.equal(campHtml.includes('taxStudioTargetFolderId') || campHtml.includes('+ Add to Campaign') || campHtml.includes('taxStudioAddToCampaign'), false, 'RT-6: campaign omits dropdown & CTA');

    const intakeSpy = (posts) => async (url, opts = {}) => {
      if (String(url).includes('/api/keywords/intake')) posts.push(JSON.parse(opts.body));
      return okJson({ success: true, created_count: 1, linked_to_folder_count: 1 });
    };
    const kwPosts = [];
    const kw = makeRig('keywords', 'keywordStudio()', '/keywords/bento-lunch', intakeSpy(kwPosts)).appInstance;
    Object.assign(kw, { selectedKeyword: { id: 71, keyword: 'bento lunch' }, activeFolderId: 1, taxStudioTargetFolderId: '2' });
    await kw.taxStudioTrackTerm('Meal Prep');
    await kw.taxStudioAddToCampaign(['Bento Lunch', 'Meal Prep']);
    assert.deepEqual(kwPosts, [{ keywords: ['Meal Prep'], folder_id: 2 }, { keywords: ['Bento Lunch', 'Meal Prep'], folder_id: 2 }], 'RT-6: dropdown beats activeFolderId');
    kw.taxStudioTargetFolderId = '';
    await kw.taxStudioAddToCampaign('Quick Snack');
    assert.deepEqual(kwPosts.at(-1), { keywords: ['Quick Snack'], folder_id: 1 }, 'RT-6: empty dropdown falls back to activeFolderId');

    const campPosts = [];
    const camp = makeRig('folders', "foldersApp('12', 'taxonomy')", '/campaigns/12/taxonomy', intakeSpy(campPosts)).appInstance;
    Object.assign(camp, { activeFolderId: 12, taxStudioTargetFolderId: '99' });
    await camp.taxStudioTrackTerm('Quick Snack');
    await camp.taxStudioAddToCampaign('Quick Snack');
    assert.deepEqual(campPosts, [{ keywords: ['Quick Snack'], folder_id: 12 }, { keywords: ['Quick Snack'], folder_id: 12 }], 'RT-6: campaign ignores stale target folder');
  });
});

describe('215.7 RT-8 stale Sync Now response fence across campaign switches', () => {
  it('ignores stale 202/409/200/error sync responses resolved after _resetTaxStudioState + campaign switch', async () => {
    const scenarios = [
      ['202 queued', (res) => res(okJson({ success: true, queued: true, retry_after_seconds: 30 }, 202))],
      ['409 overnight', (res) => res(okJson({ success: false, error: 'OVERNIGHT_STAGE_ACTIVE', retry_after_seconds: 25, message: 'Overnight running' }, 409))],
      ['200 direct', (res) => res(okJson({ success: true, queued: false }, 200))],
      ['network error', (_res, rej) => rej(new Error('network drop'))]
    ];
    for (const [label, finish] of scenarios) {
      const urls = [];
      const toasts = [];
      let [resolveSync, rejectSync] = [null, null];
      const vm = makeRig('folders', "foldersApp('12', 'taxonomy')", '/campaigns/12/taxonomy', (url) => {
        urls.push(String(url));
        return new Promise((resolve, reject) => { resolveSync = resolve; rejectSync = reject; });
      }).appInstance;
      vm.showToast = (m, t) => toasts.push({ m, t });
      vm.activeFolderId = 12;
      const syncP = vm.taxStudioTriggerSync(false);
      assert.equal(vm.taxStudioSyncing, true, `${label}: sync enters busy state`);
      vm._resetTaxStudioState();
      vm.activeFolderId = 99;
      const reqsAfterSwitch = urls.length;
      finish(resolveSync, rejectSync);
      await syncP;
      await settle();
      assert.deepEqual([vm.taxStudioSyncCooldownSec, vm._taxStudioSyncTimer, vm.taxStudioSyncing, toasts.length, urls.length], [0, null, false, 0, reqsAfterSwitch], `RT-8 (${label}): stale sync ignored`);
    }
  });
});

describe('215.8 RT-5 mid-preload tab/pairs-mode/sort switch & idle unbooted no-op', () => {
  it('fires a full request on mid-preload tab/mode/sort changes, ignores stale preload, and fires 0 HTTP when idle', async () => {
    const makeMidPreload = () => {
      const reqs = [];
      const deferred = [];
      const vm = makeRig('folders', "foldersApp('12', 'taxonomy')", '/campaigns/12/taxonomy', (url) => {
        reqs.push(String(url));
        return new Promise((resolve) => deferred.push(resolve));
      }).appInstance;
      vm.activeFolderId = 12;
      let resolvePreload = null;
      vm._consumePreload = () => new Promise((r) => { resolvePreload = r; });
      const bootP = vm.taxStudioBootFromSsr();
      return { vm, reqs, deferred, bootP, resolvePreload: (d) => resolvePreload(d) };
    };

    const a = makeMidPreload();
    assert.deepEqual([a.vm.taxStudioLoading, a.vm.taxStudioLoaded], [true, false]);
    const seqMid = a.vm._taxStudioReqSeq;
    const tabP = a.vm.taxStudioSetTab('top');
    assert.ok(a.vm._taxStudioReqSeq > seqMid && a.reqs.length === 1);
    const tabQs = new URL(a.reqs[0], 'http://localhost').searchParams;
    assert.deepEqual([tabQs.get('tab'), tabQs.get('tab_limit')], ['top', '25']);
    a.resolvePreload({ data: baseTaxonomyPayload({ surface: 'all' }) });
    await a.bootP;
    assert.deepEqual([a.vm.taxStudioActiveTab, a.vm.taxStudioLoading, a.vm.taxStudioLoaded], ['top', true, false], 'RT-5: stale preload ignored');
    a.deferred[0](okJson(baseTaxonomyPayload({ surface: 'all' })));
    await tabP;
    assert.deepEqual([a.vm.taxStudioActiveTab, a.vm.taxStudioLoaded, a.vm.taxStudioLoading, a.vm.taxStudioTopInterests.length], ['top', true, false, 3]);

    const b = makeMidPreload();
    const seq2a = b.vm._taxStudioReqSeq;
    const modeP = b.vm.taxStudioSetPairsMode('triplets');
    assert.ok(b.vm._taxStudioReqSeq > seq2a && new URL(b.reqs[0], 'http://localhost').searchParams.get('pairs_mode') === 'triplets');
    const seq2b = b.vm._taxStudioReqSeq;
    const sortP = b.vm.taxStudioSetTabSort('volume');
    const sortQs = new URL(b.reqs[1], 'http://localhost').searchParams;
    assert.ok(b.vm._taxStudioReqSeq > seq2b);
    assert.deepEqual([sortQs.get('pairs_mode'), sortQs.get('tab_sort'), sortQs.get('tab_limit')], ['triplets', 'volume', '25']);
    b.resolvePreload({ data: baseTaxonomyPayload({ surface: 'all' }) });
    await b.bootP;
    assert.equal(b.vm.taxStudioLoading, true, 'RT-5: stale preload ignored while sort in flight');
    b.deferred[0](okJson(baseTaxonomyPayload({ surface: 'all' })));
    await modeP;
    assert.equal(b.vm.taxStudioLoading, true, 'RT-5: superseded pairs_mode does not clear loading');
    b.deferred[1](okJson(baseTaxonomyPayload({ surface: 'all' })));
    await sortP;
    assert.deepEqual([b.vm.taxStudioLoaded, b.vm.taxStudioLoading, b.vm.taxStudioPairsMode, b.vm.taxStudioPairsSort], [true, false, 'triplets', 'volume']);

    const idleReqs = [];
    const ivm = makeRig('folders', "foldersApp('12', 'crossover')", '/campaigns/12', async (url) => { idleReqs.push(String(url)); return okJson(baseTaxonomyPayload()); }).appInstance;
    ivm.activeFolderId = 12;
    assert.deepEqual([ivm.taxStudioLoaded, ivm.taxStudioLoading], [false, false]);
    ivm.taxStudioSetTab('top');
    ivm.taxStudioSetPairsMode('triplets');
    ivm.taxStudioSetTabSort('volume');
    await settle();
    assert.equal(idleReqs.length, 0, 'RT-5: idle unbooted VM must fire 0 HTTP requests');
  });
});
