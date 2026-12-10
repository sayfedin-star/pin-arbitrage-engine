/**
 * tests/55-v6-post-d1763a2-closure.test.mjs
 *
 * Comprehensive 6-Pillar V6 Post-d1763a2 Closure Behavioral Suite (< 485 LOC, 0 node:fs, 0 public IPv4):
 * - Pillar 1: 6-path crawled graph seed ownership parity + WS3 fail-closed isolation
 * - Pillar 2: Campaign header top-right Settings (SPA & SSR), stable campTaxTotalUniqueSlugs, repin-excluded counts
 * - Pillar 3: 4-surface matrix UX, full-phrase modifiers, 0-orphan bridges, peak taxonomy, honest provenance, +N overflow, 1:1 Filter
 * - Pillar 4: Dual-SERP Radar rank formatting, 0 rank collisions, verified-only keyword_slug
 * - Pillar 5: Single-plus Track Selected, campaign-aware related tracking, unified cache invalidation, AI caption purge, zero-cookie dry-run
 * - Pillar 6: Redundant/truncated SEO description suppression & per-instance WeakMap isolation across all 4 stores
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { renderCampaignWorkspaceHeader } from '../src/ui/campaign-workspace-header.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { renderVisualAnnotationsMatrixHtml } from '../src/ui/shared/visual-annotations-matrix-view.mjs';
import {
  workspaceOwnsCrawledGraphSeedSql,
  workspaceCrawledGraphCandidateLinksSql,
  workspaceCrawledGraphCandidatePinIdsSql,
  otherWorkspaceCrawledGraphCandidateLinksSql,
  clusterSeedHasAnyOwnerSql
} from '../src/modules/workspaces/seed-ownership-sql.mjs';
import { queryCampaignSurfaceCounts } from '../src/modules/keywords/campaign-taxonomy-sql.mjs';
import { queryKeywordSurfaceCounts, queryKeywordTaxonomyMatchingPins } from '../src/modules/keywords/keyword-taxonomy-sql.mjs';
import {
  resolveFullPhraseAndModifierChip,
  computePhrasePinMetrics,
  isRedundantSubstringTagCombo,
  selectCampaignBridges,
  selectKeywordBridges,
  resolveTaxonomyPinProvenance,
  pickBestConstituentTaxonomy
} from '../src/modules/keywords/campaign-taxonomy-helpers.mjs';
import { getKeywordTaxonomyIntelligence } from '../src/modules/keywords/keyword-taxonomy-service.mjs';
import { mergePinIntoMap, sortByRankAsc } from '../src/modules/pulse/pulse-normalizers.mjs';
import { formatPinSummary } from '../src/modules/pulse/pulse-payload-sections.mjs';
import { trackRelatedPinCandidatesBatch } from '../src/modules/pins/related-pin-tracker.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { invalidatePinMutationCaches } from '../src/routes/pins-helpers.mjs';
import {
  isAiVisionCaptionTitle,
  extractAuthenticPinTitle,
  isRedundantOrTruncatedSeoDescription
} from '../src/domain/pin-title-engine.mjs';
import { buildRichPinMetadataPayload } from '../src/domain/pin-intelligence-meta.mjs';
import {
  hydrateGraphCandidatesZeroCookie,
  upsertMasterCatalogNonDestructiveTx,
  purgeAiVisionCaptionsTx,
  cleanRedundantSeoDescriptionsTx
} from '../scripts/lib/reconcile-v6-hydration.mjs';
import { getCachedOrFetch } from '../src/http/security-and-response.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const THREE_WS = [
  { id: 1, name: 'WS1', slug: 'ws1', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS2', slug: 'ws2', icon: 'flame', is_default: false, campaign_count: 1 },
  { id: 3, name: 'WS3', slug: 'ws3', icon: 'shield', is_default: false, campaign_count: 0 }
];
const H = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const makeRig = (studio, factoryExpr, pathname, fetchImpl = null) => instantiateStudioWithShell({
  shellCode: PAE_SHELL_TEXT,
  cmdCode: getClientJsAsset('command-palette').code,
  studioCode: getClientJsAsset(studio).code,
  factoryExpr,
  pathname,
  ...(fetchImpl ? { fetchImpl } : {})
});

describe('55.1 — Pillar 1: 6-Path Crawled Graph Seed Ownership Parity & WS3 Fail-Closed Isolation', () => {
  it('enforces all 6 canonical ownership paths across seed-ownership SQL helpers, Keyword Studio unions, and WS3 fail-closed routes', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return THREE_WS;
      if (/WITH visible_links/i.test(q)) return [{ owned: false, anchor_ts: null }];
      return [];
    });

    const sixTables = [
      'campaign_pin_graph_seeds',
      'competitor_seed_pins',
      'workspace_watchlist',
      'keyword_serp_positions',
      'workspace_newborn_pins',
      'campaign_tracked_pins'
    ];
    const fragSql = Object.assign(
      (s, ...v) => s.reduce((a, p, i) => a + p + (i < v.length ? String(v[i]) : ''), ''),
      { unsafe: (raw) => String(raw) }
    );
    const ownsSql = String(workspaceOwnsCrawledGraphSeedSql(fragSql, 3, 'cgn.seed_pin_id'));
    const candNoTs = String(workspaceCrawledGraphCandidateLinksSql(fragSql, 3, '900000001234', { includeAnchorTs: false }));
    const candWithTs = String(workspaceCrawledGraphCandidateLinksSql(fragSql, 3, '900000001234', { includeAnchorTs: true }));
    const batchIds = String(workspaceCrawledGraphCandidatePinIdsSql(fragSql, 3, ['900000001234']));
    const otherWs = String(otherWorkspaceCrawledGraphCandidateLinksSql(fragSql, 3, '900000001234'));
    const anyOwner = String(clusterSeedHasAnyOwnerSql(fragSql, 'cs', 'pin_id'));

    for (const tbl of sixTables) {
      assert.ok(ownsSql.includes(tbl), `workspaceOwnsCrawledGraphSeedSql must include ${tbl}`);
      assert.ok(candNoTs.includes(tbl), `workspaceCrawledGraphCandidateLinksSql(noTs) must include ${tbl}`);
      assert.ok(candWithTs.includes(tbl), `workspaceCrawledGraphCandidateLinksSql(withTs) must include ${tbl}`);
      assert.ok(batchIds.includes(tbl), `workspaceCrawledGraphCandidatePinIdsSql must include ${tbl}`);
      assert.ok(otherWs.includes(tbl), `otherWorkspaceCrawledGraphCandidateLinksSql must include ${tbl}`);
      assert.ok(anyOwner.includes(tbl), `clusterSeedHasAnyOwnerSql must include ${tbl}`);
    }
    assert.ok(ownsSql.includes('cluster_seeds') && ownsSql.includes('keyword_ignored_pins'));

    // Keyword Studio related + newborn SQL unions use workspace-scoped 6-path ownership
    sql.calls.length = 0;
    await queryKeywordSurfaceCounts(sql, { kid: 44, wid: 3, lowerKeyword: 'sheet pan dinner' });
    await queryKeywordTaxonomyMatchingPins(sql, { kid: 44, wid: 3, lowerKeyword: 'sheet pan dinner', surface: 'related', tags: ['dinner'], mode: 'all' });
    await queryKeywordTaxonomyMatchingPins(sql, { kid: 44, wid: 3, lowerKeyword: 'sheet pan dinner', surface: 'newborn', tags: ['dinner'], mode: 'all' });
    const joinedKwSql = sql.calls.map((c) => c.sql).join('\n');
    assert.ok(joinedKwSql.includes('candidate_graph_nodes') && joinedKwSql.includes('workspace_newborn_pins'));
    assert.ok(joinedKwSql.includes('campaign_tracked_pins') && joinedKwSql.includes('cluster_seeds'));

    // Fail-closed WS3 isolation on Related Pins & Dossier API
    const app = makeTestApp({ sql });
    try {
      const relRes = await app.inject({ method: 'GET', url: '/api/pins/900000001234/related-pins', headers: H(3) });
      assert.equal(relRes.statusCode, 404);
      assert.equal(relRes.json().error, 'NOT_FOUND');
      const dosRes = await app.inject({ method: 'GET', url: '/api/pins/900000001234', headers: H(3) });
      assert.equal(dosRes.statusCode, 404);
    } finally {
      await app.close();
    }
  });
});

describe('55.2 — Pillar 2: Campaign Header Declutter, Stable campTaxTotalUniqueSlugs & Repin-Excluded Counts', () => {
  it('places Settings top-right in SPA & SSR headers, drops duplicate Campaign #N, stabilizes campTaxTotalUniqueSlugs across surfaces, and excludes repins', async () => {
    for (const mode of ['spa', 'ssr']) {
      const hdr = renderCampaignWorkspaceHeader({ activeRoom: 'taxonomy', folderId: '12', folder: { id: 12, name: 'Dinner Q4' }, mode });
      const navIdx = hdr.indexOf('aria-label="Campaign rooms"');
      const settingsIdx = hdr.indexOf('aria-label="Campaign settings"');
      assert.ok(navIdx > 0 && settingsIdx > 0 && settingsIdx < navIdx, `Settings must sit in top-right action bar before nav tabs (${mode})`);
      assert.ok(!hdr.includes('Campaign #12'), `Must not duplicate Campaign #12 in ${mode} header`);
      if (mode === 'spa') assert.ok(hdr.includes('campTaxTotalUniqueSlugs'));
    }

    const folderHtml = getCampaignFoldersPageHtml('12', 'crossover', { id: 12, name: 'Dinner Q4' });
    assert.ok(folderHtml.includes('Tracked Newborn') && folderHtml.includes('Tracked Related'));
    assert.ok(Buffer.byteLength(folderHtml, 'utf8') < 420 * 1024);

    // Repin exclusion in campaign surface count SQL
    const sql = createMockSql(() => [{ all_pins: 100, active_serp_pins: 50, vault_pins: 10, newborn_pins: 20, related_pins: 20, kw_pivots_count: 15, total_unique_slugs: 2514 }]);
    const counts = await queryCampaignSurfaceCounts(sql, { fid: 12, wid: 1 });
    assert.equal(counts.total_unique_slugs, 2514);
    assert.ok(sql.calls.some((c) => /COALESCE\(ump\.is_repin,\s*FALSE\)\s*=\s*FALSE/i.test(c.sql)));

    // Client stability of campTaxTotalUniqueSlugs across surface switches
    const rig = makeRig('folders', "foldersApp('12', 'taxonomy')", '/campaigns/12/taxonomy', async (url) => {
      const u = String(url);
      const isVault = u.includes('surface=vault');
      return okJson({
        success: true, folder_id: 12, surface: isVault ? 'vault' : 'all',
        surface_counts: { all: 100, active_serp: 50, vault: 10, newborn: 20, related: 20, keywords_pivots: 15, total_unique_slugs: 2514 },
        telemetry: { total_unique_slugs: isVault ? 42 : 2514, campaign_total_unique_slugs: 2514, mapped_count: isVault ? 40 : 2000, unmapped_count: 2, pending_count: 0 },
        taxonomy_hierarchy: { roots: [], top_niches: [], standalone: null },
        explorer: { total: 1, page: 1, limit: 50, rows: [], all_rows: [] },
        matrix: { pairs: [], triplets: [], bridges: [], modifiers: [] }
      });
    });
    const vm = rig.appInstance;
    await vm.fetchCampaignTaxonomy({ surface: 'all' });
    assert.equal(vm.campTaxTotalUniqueSlugs, 2514);
    await vm.campTaxSetSurface('vault');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(vm.campTaxTelemetry.total_unique_slugs, 42);
    assert.equal(vm.campTaxTotalUniqueSlugs, 2514, 'Header badge must remain stable at 2,514 across surface switches');
  });
});

describe('55.3 — Pillar 3: Zero-Dup Matrix, Full-Phrase Modifiers, 0-Orphan Bridges, Peak Tax, Provenance, +N Overflow & 1:1 Filter', () => {
  it('verifies matrix backend helpers, full-phrase Track Keywords, uncapped +N tags, and 1:1 4-surface Filter in Campaign & Keyword Studio', async () => {
    const matrixHtml = renderVisualAnnotationsMatrixHtml({ id: 'test-matrix', useKwClasses: true });
    assert.ok(matrixHtml.includes('row._isMultiTag') && matrixHtml.includes('!row._isMultiTag'));
    assert.ok(matrixHtml.includes('flex-wrap gap-1 break-words leading-snug'));
    assert.ok(matrixHtml.includes('row._isPeakTax') && matrixHtml.includes('row.kw_count'));

    // Full-phrase Intent Modifiers + secondary modifier_chip + word-boundary matching
    const modInfo = resolveFullPhraseAndModifierChip({ term: 'sheet pan chicken dinner', display_label: 'chicken' }, 'sheet-pan-chicken-dinner');
    assert.equal(modInfo.fullTermRaw, 'sheet pan chicken dinner');
    assert.equal(modInfo.modifierChip, 'chicken');
    const pm = computePhrasePinMetrics('lunch-box', [
      { pin_idx: 1, title_slug: 'easy-lunch-box-ideas', tag_slugs: [], saves: 100, vel: 12 },
      { pin_idx: 2, title_slug: 'outlunch-boxer-dog', tag_slugs: ['outlunch-boxer'], saves: 500, vel: 99 }
    ]);
    assert.equal(pm.pin_count, 1, 'Word-boundary slug matching must reject substring false positives');

    // 0-orphan Bridges + redundant substring combo dedup + peak tag taxonomy
    assert.equal(isRedundantSubstringTagCombo(['dinner', 'easy-dinner']), true);
    assert.equal(isRedundantSubstringTagCombo(['dinner', 'crockpot']), false);
    const campBridges = selectCampaignBridges([
      { slug: 'orphan', pin_count: 1, kw_count: 1, daily_save_velocity: 99 },
      { slug: 'valid-bridge', pin_count: 3, kw_count: 2, daily_save_velocity: 20 }
    ]);
    assert.deepEqual(campBridges.map((b) => b.slug), ['valid-bridge']);
    const kwBridges = selectKeywordBridges([
      { slug: 'orphan', pin_count: 1, daily_save_velocity: 99 },
      { slug: 'anchor', pin_count: 2, daily_save_velocity: 10 }
    ]);
    assert.deepEqual(kwBridges.map((b) => b.slug), ['anchor']);
    const taxMap = new Map([
      ['dinner', { taxonomy_status: 'mapped', search_volume: 12000, category_tree: 'Food > Dinner', parent_branch: 'Food', display_links: [], is_standalone: false }],
      ['crockpot', { taxonomy_status: 'mapped', search_volume: 45000, category_tree: 'Food > Slow Cooker', parent_branch: 'Food', display_links: [], is_standalone: false }]
    ]);
    const peakTax = pickBestConstituentTaxonomy(['dinner', 'crockpot'], taxMap, ['Dinner', 'Crockpot']);
    assert.equal(peakTax.is_peak_tag_taxonomy, true);
    assert.equal(peakTax.peak_tag_label, 'Crockpot');
    assert.equal(peakTax.search_volume, 45000);

    // Honest provenance badges
    assert.equal(resolveTaxonomyPinProvenance({ surfaces: ['vault'], displaced_rank: 9 }).surface_badge, 'Vault · Was #9');
    assert.equal(resolveTaxonomyPinProvenance({ surfaces: ['active_serp'], active_rank_position: 4, active_guest_rank_position: 1 }).surface_badge, '#4 · G#1');
    assert.equal(resolveTaxonomyPinProvenance({ surfaces: ['active_serp'], active_guest_rank_position: 1 }).surface_badge, 'Guest #1');

    // Campaign Studio: Track Keywords full phrase, uncapped +8 overflow (9 tags), and 1:1 Filter
    const campPosts = [];
    const campUrls = [];
    const campRig = makeRig('folders', "foldersApp('12', 'taxonomy')", '/campaigns/12/taxonomy', async (url, opts = {}) => {
      campUrls.push(String(url));
      if (opts.method === 'POST') { campPosts.push(JSON.parse(opts.body)); return okJson({ success: true, added_count: 1 }); }
      if (String(url).includes('/taxonomy/pins')) return okJson({ success: true, total: 1, total_pages: 1, pins: [{ pin_id: '900000005555', title: 'Matched', creation_method: 'tailwind', surface_badge: 'Vault · Was #9', visual_annotations: ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9'] }] });
      return okJson({
        success: true, folder_id: 12, surface: 'all',
        surface_counts: { all: 5, active_serp: 2, vault: 1, newborn: 1, related: 1, keywords_pivots: 1, total_unique_slugs: 5 },
        telemetry: { total_unique_slugs: 5, campaign_total_unique_slugs: 5, mapped_count: 5, unmapped_count: 0, pending_count: 0 },
        taxonomy_hierarchy: { roots: [], top_niches: [], standalone: null },
        explorer: { total: 1, page: 1, limit: 50, rows: [], all_rows: [{ slug: 'sheet-pan-chicken-dinner', label: 'Sheet Pan Chicken Dinner', term: 'sheet pan chicken dinner', track_term: 'sheet pan chicken dinner', modifier_chip: 'chicken', pin_count: 4, daily_save_velocity: 18 }] },
        matrix: {
          pairs: [{ key: 'pair:a||b', label: 'Dinner + Crockpot', tags: ['Dinner', 'Crockpot'], pin_count: 4, kw_count: 3, is_peak_tag_taxonomy: true, peak_tag_label: 'Crockpot', search_volume: 45000, taxonomy_status: 'mapped', daily_save_velocity: 22 }],
          triplets: [], bridges: [],
          modifiers: [{ key: 'mod:1', label: 'Sheet Pan Chicken Dinner', term: 'sheet pan chicken dinner', track_term: 'sheet pan chicken dinner', modifier_chip: 'chicken', pin_count: 4, daily_save_velocity: 18 }]
        }
      });
    });
    const cvm = campRig.appInstance;
    await cvm.fetchCampaignTaxonomy({ surface: 'all' });
    cvm.campTaxToggleRow(cvm.campTaxRowTrackTerm(cvm.campTaxExplorerRows[0]));
    await cvm.campTaxTrackSelected();
    assert.deepEqual(campPosts[0].keywords, ['sheet pan chicken dinner']);

    const nineTagPin = { pin_id: '900000005555', creation_method: 'tailwind', surface_badge: 'Vault · Was #9', visual_annotations: ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9'] };
    assert.equal(cvm.sharedMatrixPinCreationMethod(nineTagPin), 'Tailwind');
    assert.equal(cvm.sharedMatrixPinBadge(nineTagPin), 'Vault · Was #9');
    assert.equal(cvm.sharedMatrixPinFirstTag(nineTagPin), 'T1');
    assert.equal(cvm.sharedMatrixPinMoreCount(nineTagPin), 8, '9 tags must show +8 uncapped');
    assert.equal(cvm.sharedMatrixPinMoreTags(nineTagPin).length, 8);

    cvm.sharedMatrixApplyFilter({ tab: 'modifiers', label: 'Sheet Pan Chicken Dinner', track_term: 'sheet pan chicken dinner' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(cvm.campTaxViewMode, 'pins');
    assert.equal(cvm.campTaxPatternFilter.mode, 'modifier');
    assert.ok(campUrls.some((u) => u.includes('/taxonomy/pins?') && u.includes('mode=modifier') && u.includes('sheet+pan+chicken+dinner')));

    // Keyword Studio: Track Keywords full phrase + 1:1 Filter
    const kwPosts = [];
    const kwUrls = [];
    const kwRig = makeRig('keywords', 'keywordStudio()', '/keywords/sheet-pan', async (url, opts = {}) => {
      kwUrls.push(String(url));
      if (opts.method === 'POST') { kwPosts.push(JSON.parse(opts.body)); return okJson({ success: true }); }
      if (String(url).includes('/taxonomy/pins')) return okJson({ success: true, total: 1, pins: [nineTagPin] });
      return okJson({
        success: true, keyword_id: 55, surface: 'all',
        surface_counts: { all: 4, serp: 2, vault: 1, newborn: 1, related: 0, keywords: 1 },
        summary: { total_terms: 1, mapped_terms: 1, unmapped_terms: 0, pending_terms: 0, max_volume: 9000, total_volume: 9000 },
        rows: [{ slug: 'sheet-pan-chicken-dinner', label: 'Sheet Pan Chicken Dinner', term: 'sheet pan chicken dinner', track_term: 'sheet pan chicken dinner', modifier_chip: 'chicken', pin_count: 3, daily_save_velocity: 14, sources: ['expansion'] }],
        matrix: { pairs: [], triplets: [], bridges: [], modifiers: [{ key: 'mod:k1', label: 'Sheet Pan Chicken Dinner', track_term: 'sheet pan chicken dinner', modifier_chip: 'chicken', pin_count: 3, daily_save_velocity: 14 }] }
      });
    });
    const kvm = kwRig.appInstance;
    kvm.selectedKeyword = { id: 55, keyword: 'sheet pan', slug: 'sheet-pan' };
    await kvm.fetchKeywordTaxonomy('all');
    kvm.kwTaxToggleSelect('sheet-pan-chicken-dinner');
    await kvm.kwTaxTrackSelected();
    assert.deepEqual(kwPosts[0].keywords, ['sheet pan chicken dinner']);
    kvm.sharedMatrixApplyFilter({ tab: 'modifiers', label: 'Sheet Pan Chicken Dinner', track_term: 'sheet pan chicken dinner' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(kvm.kwTaxViewMode, 'pins');
    assert.equal(kvm.kwTaxPatternFilter.mode, 'modifier');
    assert.ok(kwUrls.some((u) => u.includes('/api/keywords/55/taxonomy/pins?') && u.includes('mode=modifier')));
    assert.equal(kvm.kwTaxPinAllTags(nineTagPin).length, 9);
  });
});

describe('55.4 — Pillar 4: Dual-SERP Radar Rank Formatting, 0 Rank Collisions & Verified-Only keyword_slug', () => {
  it('formats Auth/Dual/Guest/Vault ranks accurately, avoids rank cross-contamination, and restricts keyword_slug to keyword_id > 0', () => {
    const pinMap = new Map();
    mergePinIntoMap(pinMap, { pin_id: '940000000001', keyword_id: 10, keyword_text: 'Auth Only', keyword_slug: 'auth-only', rank_position: 1, save_count: 500, daily_save_velocity: 10 }, 'active_serp');
    mergePinIntoMap(pinMap, { pin_id: '940000000002', keyword_id: 11, keyword_text: 'Dual Rank', keyword_slug: 'dual-rank', rank_position: 4, guest_rank_position: 1, save_count: 600, daily_save_velocity: 12 }, 'active_serp');
    mergePinIntoMap(pinMap, { pin_id: '940000000003', keyword_id: 12, keyword_text: 'Guest Only', keyword_slug: 'guest-only', rank_position: null, guest_rank_position: 1, save_count: 700, daily_save_velocity: 15 }, 'active_serp');
    mergePinIntoMap(pinMap, { pin_id: '940000000004', keyword_id: 13, keyword_text: 'Vault Pin', keyword_slug: 'vault-pin', rank_position: 1, last_known_rank: 13, is_displaced: true, save_count: 800, daily_save_velocity: 18 }, 'vault_surge');
    mergePinIntoMap(pinMap, { pin_id: '940000000005', keyword_id: null, keyword_text: 'Seed Query Only', keyword_slug: 'seed-query-only', save_count: 400, daily_save_velocity: 9 }, 'campaign_tracked');

    const p1 = formatPinSummary(pinMap.get('940000000001'));
    const p2 = formatPinSummary(pinMap.get('940000000002'));
    const p3 = formatPinSummary(pinMap.get('940000000003'));
    const p4 = formatPinSummary(pinMap.get('940000000004'));
    const p5 = formatPinSummary(pinMap.get('940000000005'));

    assert.equal(p3.rank_position, null, 'Guest-only pin must not collide into Auth rank_position');
    assert.equal(p3.guest_rank_position, 1);
    assert.equal(p4.rank_position, null, 'Vault surge pin must not expose live Auth rank #1');
    assert.equal(p4.last_known_rank, 13);
    assert.equal(p1.keyword_slug, 'auth-only');
    assert.equal(p5.keyword_slug, undefined, 'Unverified seed without keyword_id must omit keyword_slug');
    assert.ok(sortByRankAsc({ rank_position: 2 }, { rank_position: null, guest_rank_position: 1 }) < 0);

    const rvm = makeRig('radar', 'window.radarApp()', '/radar').appInstance;
    assert.equal(rvm.pinRankLabel(p1), '#1');
    assert.equal(rvm.pinRankLabel(p2), '#4 · G#1');
    assert.equal(rvm.pinRankLabel(p3), 'Guest #1');
    assert.equal(rvm.pinRankLabel(p4), 'Was #13');
    assert.equal(rvm.pinKeywordSlug(p1), 'auth-only');
    assert.equal(rvm.pinKeywordSlug(p5), '');
    assert.ok(Buffer.byteLength(getRadarPageHtml(), 'utf8') < 300 * 1024);
  });
});

describe('55.5 — Pillar 5: Single-Plus Track, Campaign-Aware Tracking, Cache Invalidation, AI Captions & Zero-Cookie Reconcile', () => {
  it('enforces single-plus UI, ignores has_dossier, links parent campaign, busts caches, rejects passive AI captions, and runs dry-run/skip-network idempotently', async () => {
    const detailHtml = getPinDetailPageHtml('900000001234');
    assert.ok(detailHtml.includes('related-target-campaign') && detailHtml.includes("'Track Selected'"));
    assert.ok(!detailHtml.includes("'+ Track Selected'"), 'Must not double-render plus icon + text plus');
    assert.ok(Buffer.byteLength(detailHtml, 'utf8') < 300 * 1024);

    // isRelatedNodeTracked ignores has_dossier + target campaign payload builder
    const pvm = makeRig('pin-details', "window.pinDetailApp('900000001234')", '/pin/900000001234').appInstance;
    assert.equal(pvm.isRelatedNodeTracked({ pin_id: '900000009999', has_dossier: true, is_tracked: false, is_watchlisted: false }), false);
    assert.equal(pvm.isRelatedNodeTracked({ pin_id: '900000009999', has_dossier: false, is_tracked: true }), true);
    pvm.relatedTargetFolderId = '19';
    assert.deepEqual({ ...pvm._buildRelatedTrackPayload({ candidate_pin_id: '900000009999' }) }, { candidate_pin_id: '900000009999', folder_id: 19 });
    pvm.relatedTargetFolderId = 'none';
    assert.deepEqual({ ...pvm._buildRelatedTrackPayload({ candidate_pin_id: '900000009999' }) }, { candidate_pin_id: '900000009999', folder_id: 'none', watchlist_only: true });

    // Auto-linked parent campaign in trackRelatedPinCandidatesBatch
    const sql = createMockSql((q) => {
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
      if (/FROM \(\s*SELECT ctp\.folder_id/i.test(q)) return [{ folder_id: 19, folder_name: 'Dinner Q4' }];
      if (/FROM candidate_graph_nodes cgn/i.test(q)) return [{ seed_pin_id: '900000001234', candidate_pin_id: '900000009999', title: 'Garlic Bread', saves: 200, repins: 30 }];
      if (/INSERT INTO universal_master_pins/i.test(q)) return [{ pin_id: '900000009999', is_insert: true }];
      if (/INSERT INTO workspace_watchlist/i.test(q)) return [{ id: 1 }];
      return [];
    });
    const tracked = await trackRelatedPinCandidatesBatch({
      sql, seedPinId: '900000001234', candidatePinIds: ['900000009999'], workspaceId: 1, singleMode: true,
      hydratePinFn: async () => ({ ok: false })
    });
    assert.equal(tracked.folder_id, 19);
    assert.equal(tracked.folder_name, 'Dinner Q4');
    assert.deepEqual(tracked.enrolled_campaigns, [{ folder_id: 19, name: 'Dinner Q4' }]);
    assert.ok(sql.calls.some((c) => /INSERT INTO campaign_tracked_pins/i.test(c.sql)));

    // Unified cache invalidation (invalidateKeywordTaxonomyCache + workspace edge prefixes)
    let kwTaxCalls = 0;
    const kwSql = createMockSql((q) => {
      if (/WITH kw_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords tk/i.test(q)) { kwTaxCalls += 1; return [{ id: 88, keyword: 'pasta', canonical_keyword: 'pasta', term: 'pasta', slug: 'pasta' }]; }
      return [];
    });
    await getKeywordTaxonomyIntelligence(kwSql, 88, { workspaceId: 2, surface: 'all' });
    const callsAfterWarm = kwTaxCalls;
    const edgeHits = new Map();
    for (const pfx of ['pins', 'folders', 'newborn', 'search:autocomplete']) {
      await getCachedOrFetch(`ws:2:${pfx}:probe`, async () => { edgeHits.set(pfx, (edgeHits.get(pfx) || 0) + 1); return { ok: true }; }, 60);
    }
    await invalidatePinMutationCaches('900000009999', 2);
    for (const pfx of ['pins', 'folders', 'newborn', 'search:autocomplete']) {
      await getCachedOrFetch(`ws:2:${pfx}:probe`, async () => { edgeHits.set(pfx, (edgeHits.get(pfx) || 0) + 1); return { ok: true }; }, 60);
      assert.equal(edgeHits.get(pfx), 2, `Prefix ${pfx} must be invalidated`);
    }
    await getKeywordTaxonomyIntelligence(kwSql, 88, { workspaceId: 2, surface: 'all' });
    assert.ok(kwTaxCalls > callsAfterWarm, 'invalidateKeywordTaxonomyCache must force fresh query');

    // Passive "is/are shown in/on" AI vision caption rejection across title & OCR
    const passiveCap = 'A ceramic bowl of soup is shown on a wooden kitchen table';
    assert.equal(isAiVisionCaptionTitle(passiveCap), true);
    assert.equal(extractAuthenticPinTitle({ title: passiveCap, description: '' }).title, '');
    assert.equal(pvm.getRelatedNodeDistinctOcr({ title: 'Soup', ocr_text: passiveCap }), '');
    const relSql = createMockSql(() => [{
      seed_count: 1, has_crawled: true, seed_status: 'crawled', total_related_pins: 1,
      nodes_json: [{ candidate_pin_id: '900000009999', seed_pin_id: '900000001234', title: 'Tomato Soup', ocr_text: passiveCap, save_count: 50 }],
      reverse_edges_json: []
    }]);
    const relCtx = await loadPinRelatedPinsContext(relSql, '900000001234', { workspaceId: 1 });
    assert.equal(relCtx.nodes[0].ocr_text, null);

    // Zero-Cookie reconciliation dry-run / skip-network idempotency
    let networkDials = 0;
    const recSql = createMockSql((q) => {
      if (/FROM candidate_graph_nodes/i.test(q)) return [{ id: 1, candidate_pin_id: '900000009999', title: passiveCap, ocr_text: passiveCap }];
      if (/FROM universal_master_pins/i.test(q)) return [{ pin_id: '900000009999', description: 'A cozy weeknight garlic bread recipe with roasted herbs and melted butter.', seo_description: 'Jun 20, 2026 — A cozy weeknight garlic bread recipe with roasted herbs…' }];
      return [];
    });
    const skipped = await hydrateGraphCandidatesZeroCookie(recSql, { skipNetwork: true, fetchBatchPidgets: async () => { networkDials += 1; return new Map(); } });
    assert.equal(skipped.skipped, true);
    const dryHyd = await hydrateGraphCandidatesZeroCookie(recSql, { dryRun: true, fetchBatchPidgets: async () => { networkDials += 1; return new Map(); } });
    assert.equal(dryHyd.scanned, 1);
    assert.equal(networkDials, 0, 'skipNetwork & dryRun must make 0 network calls');
    assert.equal(await upsertMasterCatalogNonDestructiveTx(recSql, [{ pin_id: '900000009999', title: 'Valid' }], { dryRun: true }), 0);
    const aiDry = await purgeAiVisionCaptionsTx(recSql, new Map(), { dryRun: true });
    assert.equal(aiDry.cgn_ai_vision_purged, 0);
    assert.equal(aiDry.candidates.cgn_ai_vision, 1);
    const seoDry = await cleanRedundantSeoDescriptionsTx(recSql, { dryRun: true });
    assert.equal(seoDry.ump_seo_cleaned, 0);
    assert.equal(seoDry.candidates.ump_seo_redundant, 1);
  });
});

describe('55.6 — Pillar 6: SEO Description Dedup & Per-Instance WeakMap Isolation Across All 4 Stores', () => {
  it('suppresses dated/truncated SEO descriptions against full 367-char text and isolates all 4 client WeakMap stores per instance', () => {
    const fullDesc = 'This one-pan lemon herb chicken skillet comes together in under twenty-five minutes with tender seared chicken thighs, crispy golden baby potatoes, roasted garlic cloves, and a bright butter-herb pan sauce. It is the ultimate cozy weeknight dinner recipe when you want something deeply comforting, crowd-pleasing, and easy to clean up without sacrificing bold flavor.';
    assert.equal(fullDesc.length, 367);
    const truncSeo = 'Jun 20, 2026 — This one-pan lemon herb chicken skillet comes together in under twenty-five minutes with tender seared chicken thighs, crispy golden baby potatoes, roasted garlic cloves, and a bright butter-herb pan sauce. It is the ultimate cozy weeknight dinner recipe when you want something…';

    assert.equal(isRedundantOrTruncatedSeoDescription(truncSeo, fullDesc), true);
    assert.equal(isRedundantOrTruncatedSeoDescription('Distinct editorial guide to cast-iron skillet seasoning and pan care.', fullDesc), false);

    const richMeta = buildRichPinMetadataPayload({ description: fullDesc, seo_description: truncSeo });
    assert.equal(richMeta.seo_description, undefined, 'Metadata builder must strip redundant/truncated seo_description');
    const dossier = buildUnifiedDossier({
      pin: { pin_id: '900000001234', title: 'Lemon Chicken', description: fullDesc, metadata: { seo_description: truncSeo } },
      workspaceId: 1
    });
    assert.equal(dossier.seo.seo_description, null, 'Dossier builder must suppress redundant/truncated seo_description');

    // Per-instance WeakMap isolation across ALL 4 stores + Alpine v3 mergeProxies + child-scope prototype inheritance
    const wrapMergeProxy = (inst) => new Proxy({ objects: [{}, inst] }, {
      get({ objects }, prop, rec) { return Reflect.get(objects.find((o) => Reflect.has(o, prop)) || {}, prop, rec); }
    });
    const f1 = makeRig('folders', "foldersApp('1', 'taxonomy')", '/campaigns/1/taxonomy').appInstance;
    const f2 = makeRig('folders', "foldersApp('2', 'taxonomy')", '/campaigns/2/taxonomy').appInstance;
    assert.notStrictEqual(f1._sharedMatrixGetStore(), f2._sharedMatrixGetStore(), '_sharedMatrixGetStore must isolate instances');
    assert.notStrictEqual(f1._campTaxGetStore(), f2._campTaxGetStore(), '_campTaxGetStore must isolate instances');
    f1._sharedMatrixGetStore().context = 'camp-1';
    f1._campTaxGetStore().surface = 'vault';
    assert.notEqual(f2._sharedMatrixGetStore().context, 'camp-1');
    assert.notEqual(f2._campTaxGetStore().surface, 'vault');
    assert.strictEqual(Object.create(f1)._sharedMatrixGetStore(), f1._sharedMatrixGetStore());
    assert.strictEqual(Object.create(f1)._campTaxGetStore(), f1._campTaxGetStore());
    assert.strictEqual(f1._sharedMatrixGetStore.call(wrapMergeProxy(f1)), f1._sharedMatrixGetStore.call(wrapMergeProxy(f1)));
    assert.strictEqual(f1._campTaxGetStore.call(wrapMergeProxy(f1)), f1._campTaxGetStore.call(wrapMergeProxy(f1)));

    const k1 = makeRig('keywords', 'keywordStudio()', '/keywords/a').appInstance;
    const k2 = makeRig('keywords', 'keywordStudio()', '/keywords/b').appInstance;
    assert.notStrictEqual(k1._kwTaxStore(), k2._kwTaxStore(), '_kwTaxStore must isolate instances');
    k1._kwTaxStore().keywordId = 'kw-1';
    assert.notEqual(k2._kwTaxStore().keywordId, 'kw-1');
    assert.strictEqual(Object.create(k1)._kwTaxStore(), k1._kwTaxStore());
    assert.strictEqual(k1._kwTaxStore.call(wrapMergeProxy(k1)), k1._kwTaxStore.call(wrapMergeProxy(k1)));

    const p1 = makeRig('pin-details', "window.pinDetailApp('900000001234')", '/pin/900000001234').appInstance;
    const p2 = makeRig('pin-details', "window.pinDetailApp('900000009999')", '/pin/900000009999').appInstance;
    assert.notStrictEqual(p1._pinTaxGetStore(), p2._pinTaxGetStore(), '_pinTaxGetStore must isolate instances');
    p1._pinTaxGetStore().pinId = '900000001234';
    assert.notEqual(p2._pinTaxGetStore().pinId, '900000001234');
    assert.strictEqual(Object.create(p1)._pinTaxGetStore(), p1._pinTaxGetStore());
    assert.strictEqual(p1._pinTaxGetStore.call(wrapMergeProxy(p1)), p1._pinTaxGetStore.call(wrapMergeProxy(p1)));
    assert.ok(Buffer.byteLength(getKeywordsPageHtml(), 'utf8') < 420 * 1024);
  });
});
