/**
 * tests/201-pr44-overview-cleanup-linkless-and-speed.test.mjs
 *
 * PR #44 Worker 1 Offline Behavioral Contract Suite (`<= 490 NL`, 0 `node:fs`):
 * 1. Radical Campaign Overview cleanup: Signals toolbar & 4 toggles/params/counters deleted,
 *    `Tracked Only` & `Super-Pins` scopes/aliases/counters/`super_pins`/`has_super_pins` deleted,
 *    dead `domain_facts` SQL & enrichment deleted, dead browser `filteredPinsList()` /
 *    `pinMatchesMatrixItem()` deleted.
 * 2. First-class Linkless filtering (`domain=__linkless__`, zero save_count/image_url gate,
 *    human-readable Drill-Down Filter Banner) & sorting (`sort=linkless_first` across 24h/3d/all).
 * 3. O(1) 3d Creator Audience Gains directly from `competitor_profiles.delta_reach_3d` /
 *    `delta_views_3d` (zero `competitor_history_snapshots` join, authentic `< 3d` null semantics,
 *    10M+ ceiling suppression, fatal PG error rethrow).
 * 4. Conditional `modifier_blob` (`NULL::text` unless `tags.length > 0` + `modifiers`/`guided`)
 *    & Split Summary/Rollup Cache (`crossoverSummaryCache`) skipping `campaign_summary`,
 *    `top_creators_agg`, and `competitor_profiles` on page/sort/filter hits with symmetric
 *    `WS1 === WSN` eviction.
 * 5. Cross-worker contracts: W1<->W2 (`gains_5d/10d/15d` dropped, `gains_3d/7d` preserved)
 *    and W1<->W3 (`projectLeanWireFolder` live taxonomy allowlist).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { calculateFolderCrossover } from '../src/modules/keywords/folders-crossover.mjs';
import { queryAggregatedFolderPins } from '../src/modules/keywords/folders-crossover-sql.mjs';
import {
  buildCrossoverSqlFilterWhere,
  buildCrossoverSqlOrderBy
} from '../src/modules/keywords/folders-crossover-page-sql.mjs';
import * as crossoverEnrichment from '../src/modules/keywords/folders-crossover-enrichment.mjs';
import * as crossoverDedupe from '../src/modules/keywords/folders-crossover-pin-dedupe.mjs';
import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import {
  extractAuthenticRowGains,
  applyFailClosedPinAnchoring
} from '../src/modules/keywords/folders-crossover-helpers.mjs';
import {
  parseCrossoverQueryOptions,
  sliceFolderCrossoverResponse
} from '../src/modules/keywords/folders-crossover-query.mjs';
import {
  crossoverSummaryCache,
  folderForceRefreshCooldown,
  buildFolderCacheKey,
  getWorkspaceCacheRegistryStats,
  invalidateFolderCache,
  invalidateWorkspaceCaches
} from '../src/lib/cache-registry.mjs';
import { getFoldersCrossoverTableHtml } from '../src/ui/folders/folders-crossover-table.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

function bootOverviewApp(folderId = '201', fetchImpl) {
  return instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('folders').code,
    factoryExpr: `foldersApp('${folderId}', 'crossover')`,
    pathname: `/campaigns/${folderId}`,
    ...(fetchImpl ? { fetchImpl } : {})
  });
}

describe('201.1 Radical Campaign Overview Cleanup (UI + Query + SQL + Builders + Wire)', () => {
  it('removes Signals toolbar, Tracked Only, Super-Pins, dead browser fallbacks, and dead exports', () => {
    const tableHtml = getFoldersCrossoverTableHtml();
    const pageHtml = getCampaignFoldersPageHtml('201', 'crossover');

    for (const removed of [
      'Signals:', 'toggleSignalFilter', '24h Surges', 'Young Domains',
      'onlySurging24h', 'onlyFreshRockets', 'onlyBreakoutBabyDomains', 'onlyVacuumPins',
      'surging_24h_count', 'rockets_count', 'breakout_baby_domains_count', 'vacuum_pins_count',
      'Tracked Only', 'tracked_only', 'Super-Pins', 'super_only'
    ]) {
      assert.equal(tableHtml.includes(removed), false, `Overview table HTML must omit retired "${removed}"`);
      assert.equal(pageHtml.includes(removed), false, `Overview page HTML must omit retired "${removed}"`);
    }

    for (const kept of [
      "setScopeFilter('all')", "setScopeFilter('active_only')", "setScopeFilter('vault_only')",
      "setScopeFilter('newborn_only')", "setScopeFilter('related_only')", 'Keyword: All'
    ]) {
      assert.ok(tableHtml.includes(kept), `Overview table HTML must retain "${kept}"`);
    }

    const rig = bootOverviewApp('201');
    const app = rig.appInstance;
    for (const deadProp of [
      'filteredPinsList', 'pinMatchesMatrixItem', 'toggleSignalFilter',
      'onlySurging24h', 'onlyFreshRockets', 'onlyBreakoutBabyDomains', 'onlyVacuumPins'
    ]) {
      assert.equal(app[deadProp], undefined, `foldersApp must delete dead member "${deadProp}"`);
    }

    app.crossoverData = { all_pins: [{ pin_id: '11' }, { pin_id: '12' }] };
    app.crossoverPagination = { page: 2, page_size: 10, total: 35, total_filtered: 35, total_pages: 4, has_prev: true, has_next: true };
    assert.deepEqual(app.paginatedPins().map((p) => p.pin_id), ['11', '12']);
    assert.deepEqual([app.totalFilteredPins(), app.totalPages()], [35, 4]);

    assert.equal('applyDomainEnrichmentToPins' in crossoverEnrichment, false, 'Dead applyDomainEnrichmentToPins export must be removed');
    assert.equal('comparePinsByVel' in crossoverDedupe, false, 'Prod-dead comparePinsByVel export must be non-exported');
  });

  it('drops signal params, tracked/super aliases, domain_facts SQL, and dead wire fields', async () => {
    const parsed = parseCrossoverQueryOptions({
      scope: 'tracked_only',
      surging_24h: 'true',
      fresh_14d: 'true',
      young_domains: 'true',
      linkless: 'true'
    });
    for (const k of ['surging24h', 'fresh14d', 'youngDomains', 'linkless']) {
      assert.equal(k in parsed, false, `parseCrossoverQueryOptions must omit retired "${k}"`);
    }
    assert.equal(parsed.scope, 'tracked_only', 'tracked_only is no longer a fixed scope alias');
    assert.equal(parseCrossoverQueryOptions({ scope: 'super' }).scope, 'super', 'super is no longer a fixed scope alias');
    assert.equal(parseCrossoverQueryOptions({ scope: 'active' }).scope, 'active_only');

    const sql = createMockSql(() => []);
    await queryAggregatedFolderPins(sql, 201, 2, { queryOpts: parseCrossoverQueryOptions({}) });
    const q = sql.calls[0].sql;
    for (const deadSql of [
      'domain_facts', 'is_vacuum_pin', 'is_breakout_baby_domain', 'is_surging_fast',
      'is_super_pin', 'tracked_only_pins_count', 'super_pins_count',
      'vacuum_pins_count', 'breakout_baby_domains_count', 'surging_24h_count', 'rockets_count'
    ]) {
      assert.equal(q.includes(deadSql), false, `queryAggregatedFolderPins SQL must omit retired "${deadSql}"`);
    }

    const mat = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 201, workspace_id: 2, name: 'Clean', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'autumn decor' }],
      totalKeywords: 1,
      workspaceId: 2,
      pinRows: [{
        pin_id: '201000000001', title: 'Linkless Low Save Pin', domain: '', is_linkless: true,
        save_count: 15, repin_count: 2, daily_save_velocity: 3,
        rankings: [{ keyword_id: 1, keyword: 'autumn decor', rank_position: 1, is_displaced: false }]
      }]
    });
    assert.equal('super_pins' in mat, false);
    assert.equal('has_super_pins' in mat, false);
    assert.deepEqual(Object.keys(mat.summary.scope_counts).sort(), ['active_only', 'all', 'newborn_only', 'related_only', 'vault_only']);
    for (const deadCounter of [
      'tracked_only_pins_count', 'super_pins_count', 'vacuum_pins_count',
      'breakout_baby_domains_count', 'rockets_count', 'surging_24h_count'
    ]) {
      assert.equal(deadCounter in mat.summary, false, `summary must omit retired "${deadCounter}"`);
    }

    const wire = sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({}));
    assert.equal('has_super_pins' in wire, false);
    assert.equal('super_pins' in wire, false);
    for (const deadFilter of ['surging_24h', 'fresh_14d', 'young_domains', 'linkless']) {
      assert.equal(deadFilter in wire.filters, false, `wire.filters must omit retired "${deadFilter}"`);
    }
    for (const deadPinField of ['is_vacuum_pin', 'is_breakout_baby_domain', 'is_super_pin']) {
      assert.equal(deadPinField in wire.all_pins[0], false, `wire pin must omit retired "${deadPinField}"`);
    }
  });
});

describe('201.2 First-Class Linkless Filtering (domain=__linkless__) & Sorting (sort=linkless_first)', () => {
  it('wires Uploaded by user click -> setEntityFilter(__linkless__), human-readable banner, and Sort: Linkless First', () => {
    const html = getFoldersCrossoverTableHtml();
    assert.ok(html.includes(`@click="setEntityFilter('domain', '__linkless__')"`), 'Uploaded by user button must invoke setEntityFilter(domain, __linkless__)');
    assert.ok(html.includes('x-text="formatEntityFilterLabel(entityFilter)"'), 'Drill-Down Filter Banner must use human-readable label formatter');
    assert.ok(html.includes('<option value="linkless_first">Sort: Linkless First</option>'), 'Sort select must include Linkless First option');

    const toasts = [];
    const app = bootOverviewApp('201').appInstance;
    app.showToast = (m) => toasts.push(m);
    app.setEntityFilter('domain', '__linkless__');
    assert.equal(app.formatEntityFilterLabel(), 'Uploaded by user (Linkless)');
    assert.ok(toasts.some((t) => t.includes('Uploaded by user (Linkless)') && !t.includes('__linkless__')));
    app.setSortBy('linkless_first');
    const qs = app.buildCrossoverQueryString();
    assert.ok(qs.includes('domain=__linkless__') && qs.includes('sort=linkless_first'));
    assert.equal(app.formatEntityFilterLabel({ type: 'domain', value: 'kitchen.com' }), 'kitchen.com');
  });

  it('compiles case-insensitive domain=__linkless__ without save/image gates and sort=linkless_first across 24h/3d/all', async () => {
    for (const rawDomain of ['__linkless__', '__LINKLESS__']) {
      const m = createMockSql(() => []);
      const opts = parseCrossoverQueryOptions({ domain: rawDomain });
      assert.equal(opts.domain, '__linkless__');
      await m`SELECT 1 FROM base_pins bp WHERE ${buildCrossoverSqlFilterWhere(m, opts)}`;
      const q = m.calls[0].sql;
      assert.match(q, /\(bp\.is_linkless = TRUE OR LOWER\(BTRIM\(COALESCE\(bp\.domain, ''\)\)\) IN \('', 'uploaded by user', 'uploaded by pinner', 'uploaded-by-user', 'organic', 'unknown', 'n\/a', 'none', 'null', 'undefined', 'localhost'\)\)/i);
      assert.equal(/save_count\s*>=\s*100|image_url/i.test(q), false, 'Linkless filter must NOT apply save_count>=100 or image_url gates');
    }

    assert.equal(parseCrossoverQueryOptions({ sort: 'linkless_first' }).sort, 'linkless_first');
    for (const [win, metricRe] of [
      ['24h', /THEN 0 ELSE 1 END ASC,\s*bp\.fast_vel_24h DESC NULLS LAST,\s*bp\.save_count DESC NULLS LAST,\s*bp\.pin_id ASC/i],
      ['3d', /THEN 0 ELSE 1 END ASC,\s*bp\.fast_gains_3d DESC NULLS LAST,\s*bp\.fast_vel_24h DESC NULLS LAST,\s*bp\.save_count DESC NULLS LAST,\s*bp\.pin_id ASC/i],
      ['all', /THEN 0 ELSE 1 END ASC,\s*bp\.save_count DESC NULLS LAST,\s*bp\.pin_id ASC/i]
    ]) {
      const m = createMockSql(() => []);
      await m`SELECT 1 FROM base_pins bp ORDER BY ${buildCrossoverSqlOrderBy(m, 'linkless_first', win)}`;
      assert.match(m.calls[0].sql, /CASE WHEN \(bp\.is_linkless = TRUE OR LOWER\(BTRIM\(COALESCE\(bp\.domain, ''\)\)\) IN \('', 'uploaded by user', 'uploaded by pinner', 'uploaded-by-user', 'organic', 'unknown', 'n\/a', 'none', 'null', 'undefined', 'localhost'\)\) THEN 0 ELSE 1 END ASC/i);
      assert.match(m.calls[0].sql, metricRe, `linkless_first (${win}) must tie-break on window engagement metric + pin_id ASC`);
    }
  });
});

describe('201.3 O(1) 3d Creator Audience Gains (True Nullable SSOT, Zero competitor_history_snapshots Join)', () => {
  it('reads cp.delta_reach_3d & cp.delta_views_3d directly with pure null checks (no created_at heuristic), 10M+ suppression & fatal PG rethrow', async () => {
    const sql = createMockSql(() => []);
    await crossoverEnrichment.fetchCreatorEnrichment(sql, {
      creatorHandles: ['chef_new'],
      effectiveFolderId: 201,
      effectiveWorkspaceId: 2,
      skipCreatorRollup: false
    });
    const cpCall = sql.calls.find((c) => /FROM competitor_profiles cp/i.test(c.sql));
    assert.ok(cpCall, 'Expected direct competitor_profiles query');
    assert.equal(/competitor_history_snapshots|LATERAL|domain_facts/i.test(cpCall.sql), false, 'Must omit competitor_history_snapshots LATERAL and domain_facts');
    assert.match(cpCall.sql, /cp\.delta_reach_3d[\s\S]*cp\.delta_views_3d/i);
    assert.equal(/has_3d_reach_baseline|created_at\s*<=\s*NOW\(\)/i.test(cpCall.sql), false, 'P0-1: must NOT use created_at <= NOW()-3d heuristic');

    const creatorMap = new Map([
      ['aged_unsynced', { username: 'aged_unsynced', display_name: 'AgedNull', keywords_set: new Set(['k1']), pin_count: 2, total_saves: 100 }],
      ['baselined_zero', { username: 'baselined_zero', display_name: 'Flat0', keywords_set: new Set(['k1']), pin_count: 1, total_saves: 50 }],
      ['growing_creator', { username: 'growing_creator', display_name: 'Grow', keywords_set: new Set(['k1']), pin_count: 3, total_saves: 500 }],
      ['ceiling_creator', { username: 'ceiling_creator', display_name: 'Ceil', keywords_set: new Set(['k1']), pin_count: 1, total_saves: 900 }]
    ]);

    // 1. Aged unsynced/un-baselined creator (created 10d ago, delta_reach_3d: null) => strictly null (never coerced to 0)
    const onlyUnbaselined = crossoverEnrichment.buildCreatorMonopolyAndAudienceGains(
      [{ username: 'aged_unsynced', monthly_reach: 450000, profile_views: 120000, delta_reach_24h: 300, delta_reach_3d: null, delta_views_3d: null, last_synced_at: null, created_at: new Date(Date.now() - 10 * 86_400_000).toISOString() }],
      creatorMap,
      { totalKeywords: 1, safeTotalKeywords: 1 }
    );
    assert.equal(onlyUnbaselined.matched3dCreatorsCount, 0);
    assert.equal(onlyUnbaselined.creatorMonopoly.find((c) => c.username === 'aged_unsynced').reach_delta_3d, null);
    assert.equal(onlyUnbaselined.creatorMonopoly.find((c) => c.username === 'aged_unsynced').views_delta_3d, null);

    // 2. Mixed: un-baselined null -> excluded, baselined flat-0 -> 0 (counted), growing -> +4500/+12000, 10M+ ceiling -> 0
    const mixed = crossoverEnrichment.buildCreatorMonopolyAndAudienceGains([
      { username: 'aged_unsynced', monthly_reach: 450000, profile_views: 120000, delta_reach_24h: 300, delta_reach_3d: null, delta_views_3d: null, last_synced_at: null, created_at: new Date(Date.now() - 10 * 86_400_000).toISOString() },
      { username: 'baselined_zero', monthly_reach: 80000, profile_views: 20000, delta_reach_24h: 0, delta_reach_3d: 0, delta_views_3d: 0 },
      { username: 'growing_creator', monthly_reach: 250000, profile_views: 90000, delta_reach_24h: 1500, delta_reach_3d: 4500, delta_views_3d: 12000 },
      { username: 'ceiling_creator', monthly_reach: 10000001, profile_views: 10000000, delta_reach_24h: 9999, delta_reach_3d: 50000, delta_views_3d: 75000 }
    ], creatorMap, { totalKeywords: 1, safeTotalKeywords: 1 });
    assert.deepEqual([mixed.matchedCreatorsCount, mixed.matched3dCreatorsCount, mixed.clusterReach3d], [4, 3, 4500]);
    const byUser = Object.fromEntries(mixed.creatorMonopoly.map((c) => [c.username, c]));
    assert.deepEqual(
      [byUser.aged_unsynced.reach_delta_3d, byUser.baselined_zero.reach_delta_3d, byUser.growing_creator.reach_delta_3d, byUser.growing_creator.views_delta_3d, byUser.ceiling_creator.reach_delta_3d, byUser.ceiling_creator.views_delta_3d],
      [null, 0, 4500, 12000, 0, 0]
    );

    // 3. Fatal PG 42703 rethrow
    const fatalSql = createMockSql(() => { throw Object.assign(new Error('column does not exist'), { code: '42703' }); });
    await assert.rejects(() => crossoverEnrichment.fetchCreatorEnrichment(fatalSql, { creatorHandles: ['x'], effectiveFolderId: 201, effectiveWorkspaceId: 2 }), { code: '42703' });
  });
});

describe('201.4 Conditional modifier_blob & Split Summary/Rollup Cache with Symmetric WS1===WSN Eviction', () => {
  it('computes REGEXP_REPLACE modifier_blob strictly for non-empty modifiers/guided tags and NULL::text otherwise', async () => {
    const capture = async (raw) => {
      const m = createMockSql(() => []);
      await queryAggregatedFolderPins(m, 201, 2, { queryOpts: parseCrossoverQueryOptions(raw) });
      return m.calls[0].sql;
    };
    for (const noBlobCase of [{}, { tag: 'ceramic', tag_mode: 'anchors' }, { tag_mode: 'modifiers' }, { tag_mode: 'guided' }]) {
      const q = await capture(noBlobCase);
      assert.match(q, /NULL::text AS modifier_blob/i);
      assert.equal(/REGEXP_REPLACE\([\s\S]*AS modifier_blob/i.test(q), false);
    }
    for (const blobCase of [{ tag: 'ceramic', tag_mode: 'modifiers' }, { tag: 'ceramic', tag_mode: 'guided' }]) {
      const q = await capture(blobCase);
      assert.match(q, /REGEXP_REPLACE\([\s\S]*AS modifier_blob/i);
      assert.equal(/NULL::text AS modifier_blob/i.test(q), false);
    }
  });

  it('skips campaign_summary, top_creators_agg, and competitor_profiles on cached summary hits and isolates WS1===WSN eviction', async () => {
    invalidateWorkspaceCaches(null);
    const executed = [];
    const makeSql = () => createMockSql((q, vals) => {
      executed.push(q);
      if (/FROM keyword_folders kf/i.test(q)) return [{ id: Number(vals[0] || 201), workspace_id: Number(vals[1] || 1), name: 'Split Cache Camp', metadata: {} }];
      if (/FROM keyword_folder_items i/i.test(q)) return [{ id: 1, keyword: 'autumn porch' }];
      if (/AS pin_graph_seeds_count/i.test(q)) return [{ pin_graph_seeds_count: 2, promoted_ads_count: 1, pinned_domain_count: 1, creator_count: 1 }];
      if (/FROM competitor_profiles cp/i.test(q)) {
        return [{ id: 5, username: 'chef_a', monthly_reach: 120000, delta_reach_24h: 500, delta_reach_3d: 2100, has_3d_reach_baseline: true }];
      }
      if (/FROM combined_pins cp/i.test(q)) {
        const hasSum = /campaign_summary AS MATERIALIZED/i.test(q);
        return [{
          pin_id: '201900000001', title: 'Porch Pin', domain: '', is_linkless: true, creator_username: 'chef_a',
          save_count: 45, repin_count: 8, daily_save_velocity: 6,
          rankings: [{ keyword_id: 1, keyword: 'autumn porch', rank_position: 1, is_displaced: false }],
          _filtered_total: 25,
          ...(hasSum ? {
            _sql_summary: {
              total_unique_pins: 25, unique_creative_pins_count: 24, active_pins_count: 20, vault_pins_count: 5,
              newborn_pins_count: 3, related_pins_count: 2, tracked_pins_count: 5, monopoly_domain_count: 4,
              monopoly_creator_count: 1, saves_24h_total: 150, saves_24h_cov: 25, repins_24h_total: 30, repins_24h_cov: 25,
              saves_3d_total: /pin_3d_metrics/i.test(q) ? 450 : null, saves_3d_cov: /pin_3d_metrics/i.test(q) ? 25 : 0,
              repins_3d_total: /pin_3d_metrics/i.test(q) ? 90 : null, repins_3d_cov: /pin_3d_metrics/i.test(q) ? 25 : 0,
              total_saves_all: 9000, total_repins_all: 1200,
              top_creators_json: [{ username: 'chef_a', pin_count: 10, total_saves: 5000, keywords_count: 1 }]
            }
          } : {})
        }];
      }
      return [];
    });

    try {
      const sql = makeSql();
      // Cold page 1 (24h): executes campaign_summary + top_creators_agg + competitor_profiles
      const p1 = await calculateFolderCrossover(sql, 201, { workspaceId: 1, window: '24h', page: 1, page_size: 10 });
      assert.equal(p1.summary.total_unique_pins, 25);
      assert.equal('universal_tags_count' in p1.summary, false, 'Dead page-derived universal_tags_count must be retired from summary');
      assert.equal(p1.summary.competitor_audience_gains['3d'], 2100);
      assert.equal(p1.top_creators[0].username, 'chef_a');
      assert.ok(executed.some((q) => /campaign_summary AS MATERIALIZED/i.test(q)));
      assert.ok(executed.some((q) => /top_creators_agg AS/i.test(q)));
      assert.ok(executed.some((q) => /FROM competitor_profiles cp/i.test(q)));
      assert.ok(getWorkspaceCacheRegistryStats().caches.crossoverSummaryCache?.entries >= 1);

      // Page 2 + linkless sort/filter on same (ws=1, fid=201, window=24h): skips summary, top_creators_agg & competitor_profiles completely!
      executed.length = 0;
      const p2 = await calculateFolderCrossover(sql, 201, { workspaceId: 1, window: '24h', page: 2, page_size: 10, domain: '__linkless__', sort: 'linkless_first' });
      assert.equal(executed.some((q) => /campaign_summary|top_creators_agg/i.test(q)), false, 'Warm summary hit must skip campaign_summary & top_creators_agg');
      assert.equal(executed.some((q) => /FROM competitor_profiles cp/i.test(q)), false, 'Warm summary hit must skip competitor_profiles rollup query');
      assert.ok(executed.some((q) => /filtered_pins AS[\s\S]*filtered_count AS[\s\S]*paged_pins AS MATERIALIZED[\s\S]*paged_enriched AS/i.test(q)));
      assert.ok(executed.some((q) => /creator_attribution/i.test(q)), 'Must still run per-page creator_attribution');
      assert.ok(executed.some((q) => /FROM pins_daily_metrics m/i.test(q)), 'Must still run per-page queryAnchoredPinWindowMetrics');
      assert.deepEqual([p2.summary.total_unique_pins, p2.summary.competitor_audience_gains['3d'], p2.top_creators[0].username], [25, 2100, 'chef_a']);

      // Symmetric WS1 === WSN & prefix-trap folder isolation (201 vs 2010 vs WS2:201)
      await calculateFolderCrossover(sql, 2010, { workspaceId: 1, window: '24h', page: 1, page_size: 10 });
      await calculateFolderCrossover(sql, 201, { workspaceId: 2, window: '24h', page: 1, page_size: 10 });
      assert.ok(crossoverSummaryCache.get(`${buildFolderCacheKey(201, 1)}:summary:24h`));
      assert.ok(crossoverSummaryCache.get(`${buildFolderCacheKey(2010, 1)}:summary:24h`));
      assert.ok(crossoverSummaryCache.get(`${buildFolderCacheKey(201, 2)}:summary:24h`));

      invalidateFolderCache(201, 1);
      assert.equal(crossoverSummaryCache.get(`${buildFolderCacheKey(201, 1)}:summary:24h`), undefined, 'WS1 folder 201 summary must evict');
      assert.ok(crossoverSummaryCache.get(`${buildFolderCacheKey(2010, 1)}:summary:24h`), 'WS1 sibling prefix-trap folder 2010 summary must stay warm');
      assert.ok(crossoverSummaryCache.get(`${buildFolderCacheKey(201, 2)}:summary:24h`), 'WS2 folder 201 summary must stay warm');

      invalidateFolderCache(null, 2);
      assert.equal(crossoverSummaryCache.get(`${buildFolderCacheKey(201, 2)}:summary:24h`), undefined, 'WS2 workspace eviction must clear WS2 summary');
      assert.ok(crossoverSummaryCache.get(`${buildFolderCacheKey(2010, 1)}:summary:24h`), 'WS2 workspace eviction must preserve WS1 summary');
    } finally {
      invalidateWorkspaceCaches(null);
    }
  });

  it('hardens P1-1 delimiter collisions, P1-2 concurrent summary invalidation race, P1-3 degraded refresh eviction & P2-1 pinId-only folders_ws bump', async () => {
    // P1-1: Zero delimiter collisions across | and , boundaries
    const collisionPairs = [
      [{ domain: '__linkless__|c=alice', creator: 'bob' }, { domain: '__linkless__', creator: 'alice|c=bob' }],
      [{ tag: ['a,b', 'c'] }, { tag: 'a,b,c' }],
      [{ q: 'pizza|t=vegan', tag: ['keto'] }, { q: 'pizza', tag: ['vegan|t=keto'] }],
      [{ tag_mode: 'anchors|d=etsy.com', domain: '' }, { tag_mode: 'anchors', domain: 'etsy.com|d=' }]
    ];
    for (const [a, b] of collisionPairs) {
      assert.notEqual(parseCrossoverQueryOptions(a).cacheSuffix, parseCrossoverQueryOptions(b).cacheSuffix);
    }

    // P1-2, P1-3 & P2-1 behavioral concurrency/degraded/pin-scope cache locks
    invalidateWorkspaceCaches(null);
    try {
      let currentTotal = 10;
      let pauseOnce = true;
      let degradePdm = false;
      let resumeReqA = null;
      let enteredReqA = null;
      const enteredPromise = new Promise((r) => { enteredReqA = r; });
      const releasePromise = new Promise((r) => { resumeReqA = r; });
      const sql = createMockSql(async (q, vals) => {
        if (/FROM keyword_folders kf/i.test(q)) return [{ id: Number(vals[0] || 7), workspace_id: Number(vals[1] || 1), name: 'Race Camp', metadata: {} }];
        if (/FROM keyword_folder_items i/i.test(q)) return [{ id: 1, keyword: 'race kw' }];
        if (/AS pin_graph_seeds_count/i.test(q)) return [{ pin_graph_seeds_count: 0, promoted_ads_count: 0, pinned_domain_count: 0, creator_count: 0 }];
        if (/FROM pins_daily_metrics m/i.test(q)) {
          if (degradePdm) throw new Error('simulated pdm timeout');
          return [];
        }
        if (/FROM combined_pins cp/i.test(q)) {
          const snapTotal = currentTotal;
          if (pauseOnce) { pauseOnce = false; enteredReqA(); await releasePromise; }
          const hasSum = /campaign_summary AS MATERIALIZED/i.test(q);
          return [{
            pin_id: '701000000001', title: 'Race Pin', domain: 'x.com', save_count: 100, repin_count: 5,
            rankings: [{ keyword_id: 1, keyword: 'race kw', rank_position: 1, is_displaced: false }],
            _filtered_total: snapTotal,
            ...(hasSum ? { _sql_summary: { total_unique_pins: snapTotal, unique_creative_pins_count: snapTotal, active_pins_count: snapTotal, total_saves_all: 100, total_repins_all: 5, top_creators_json: [] } } : {})
          }];
        }
        return [];
      });

      // P1-2: Concurrent invalidation mid-SQL rejects stale summary write (no split-brain)
      const pA = calculateFolderCrossover(sql, 7, { workspaceId: 1, window: '24h', page: 1, pageSize: 10 });
      await enteredPromise;
      currentTotal = 99;
      invalidateFolderCache(7, 1);
      resumeReqA();
      assert.equal((await pA).summary.total_unique_pins, 10);
      assert.equal(crossoverSummaryCache.get(`${buildFolderCacheKey(7, 1)}:summary:24h`), undefined, 'P1-2: stale reqA summary must not be cached');
      const pB = await calculateFolderCrossover(sql, 7, { workspaceId: 1, window: '24h', page: 1, pageSize: 10 });
      assert.equal(pB.summary.total_unique_pins, 99, 'P1-2: post-invalidation reqB must return fresh 99');

      // P1-3: Degraded refresh=true evicts pre-existing stale view (99) & clears cooldown so next read gets fresh 123
      currentTotal = 123;
      degradePdm = true;
      const pDeg = await calculateFolderCrossover(sql, 7, { workspaceId: 1, window: '24h', page: 1, pageSize: 10, refresh: true });
      assert.equal(pDeg.degraded, true);
      assert.equal(folderForceRefreshCooldown.has(buildFolderCacheKey(7, 1)), false, 'P1-3: degraded refresh must release cooldown');
      degradePdm = false;
      const pFresh = await calculateFolderCrossover(sql, 7, { workspaceId: 1, window: '24h', page: 1, pageSize: 10, refresh: false });
      assert.equal(pFresh.summary.total_unique_pins, 123, 'P1-3: stale 99 view must be evicted on degraded refresh');

      // P2-1: pinId-only invalidation (scopes: ['pins']) bumps folders_ws and evicts WS1 Overview caches without touching WS2
      await calculateFolderCrossover(sql, 7, { workspaceId: 2, window: '24h', page: 1, pageSize: 10 });
      invalidateWorkspaceCaches(1, { pinId: '701000000001', scopes: ['pins'] });
      assert.equal(crossoverSummaryCache.get(`${buildFolderCacheKey(7, 1)}:summary:24h`), undefined, 'P2-1: pinId-only invalidation must evict WS1 summary');
      assert.ok(crossoverSummaryCache.get(`${buildFolderCacheKey(7, 2)}:summary:24h`), 'P2-1: WS2 summary must remain warm');
    } finally {
      invalidateWorkspaceCaches(null);
    }
  });
});

describe('201.5 Cross-Worker Interface Contracts (W1<->W2 & W1<->W3)', () => {
  it('enforces W1<->W2 gains_3d/gains_7d retention without gains_5d/10d/15d and W1<->W3 projectLeanWireFolder allowlist', () => {
    const safeNum = (v, fb = null) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fb);
    const extracted = extractAuthenticRowGains({
      save_count: 500, delta_saves_24h: 20, gains_3d: 60, gains_5d: 100, gains_7d: 140, gains_10d: 200, gains_15d: 300
    }, safeNum);
    assert.deepEqual(extracted, { gains_3d: 60, gains_7d: 140, gains_24h: 20 });

    const ceilExtracted = extractAuthenticRowGains({
      save_count: 10000001, delta_saves_24h: 20, gains_3d: 60, gains_7d: 140
    }, safeNum);
    assert.deepEqual(ceilExtracted, { gains_3d: 0, gains_7d: 0, gains_24h: 0 });

    const day1Pin = {
      pin_id: '999', save_count: 400, repin_count: 50,
      daily_save_velocity: 10, effective_velocity: 10, delta_saves_24h: 10,
      gains_3d: 30, gains_7d: 70, _ws_anchor_date: '2026-12-10', _first_discovered_at: '2026-12-10'
    };
    applyFailClosedPinAnchoring(day1Pin, { rr: null, repinWindowDegraded: false, todayStr: '2026-12-10', safeNum });
    assert.deepEqual([day1Pin.gains_3d, day1Pin.gains_7d, day1Pin.repins_gains_3d, day1Pin.repins_gains_7d], [null, null, null, null]);
    for (const dead of ['gains_5d', 'gains_10d', 'gains_15d', 'repins_gains_5d', 'repins_gains_10d', 'repins_gains_15d']) {
      assert.equal(dead in day1Pin, false, `applyFailClosedPinAnchoring must not emit dead "${dead}"`);
    }

    const projected = sliceFolderCrossoverResponse({
      _crossover_schema_v: 10,
      _sql_filtered_total: 0,
      folder: {
        id: 201,
        name: 'Lean Meta',
        metadata: {
          status: 'active',
          serp_top_n_inherited: true,
          pause_crawlers: false,
          block_fleet: false,
          taxonomy_refresh_days: 14,
          taxonomy_last_synced_at: '2026-12-01T00:00:00Z',
          taxonomy_scope_include_related: true,
          extra_unknown: 'drop'
        }
      },
      summary: { total_unique_pins: 0 },
      all_pins: [],
      top_creators: []
    }, parseCrossoverQueryOptions({}));
    assert.deepEqual(projected.folder.metadata, {
      taxonomy_refresh_days: 14,
      taxonomy_last_synced_at: '2026-12-01T00:00:00Z',
      taxonomy_scope_include_related: true
    });
  });
});
