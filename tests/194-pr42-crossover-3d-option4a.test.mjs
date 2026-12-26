/**
 * tests/194-pr42-crossover-3d-option4a.test.mjs
 *
 * PR #42 Worker 4 Offline Behavioral Contract Suite (`<= 490 NL`, 0 `node:fs`):
 * 1. Option 4A `0 ms` default `24h`/`all` path: `queryAggregatedFolderPins` omits `pin_3d_metrics`
 *    and executes zero `pins_daily_metrics` scans before `paged_pins AS MATERIALIZED`.
 * 2. Option 4A `window=3d` path: conditional `pin_3d_metrics` CTE restricted strictly to
 *    `(NOW() AT TIME ZONE 'UTC')::date - 6` AND `COALESCE(cp.ws_anchor_date, DATE '1970-01-01')`,
 *    with tombstone/Day-1/`<3d` span/`>=10,000,001` ceiling/canonical hydration-jump parity,
 *    `fast_gains_3d` + `fast_repins_3d` ORDER BY, and campaign-wide `saves_3d_total`/`repins_3d_total`.
 * 3. `useSqlFullSummary` trusts SQL `campaign_summary` on both multi-page and single-page campaigns,
 *    preserving zero-gain (`0`) suppression and P1-13 workspace-anchored 24h parity.
 * 4. Clean-slate zero-shim: `sliceFolderCrossoverResponse` has zero `!_sql_paginated` JS filter/sort
 *    fallback, `calculateFolderCrossover` omits `_unpaginatedBase` caching, and DB `.catch` guards
 *    rethrow fatal PostgreSQL SQL errors via `isFatalPgSqlError`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { queryAggregatedFolderPins } from '../src/modules/keywords/folders-crossover-sql.mjs';
import {
  buildCrossoverSqlFilterWhere,
  buildCrossoverSqlOrderBy,
  buildCrossoverPin3dMetricsCteSql
} from '../src/modules/keywords/folders-crossover-page-sql.mjs';
import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import { calculateFolderCrossover } from '../src/modules/keywords/folders-crossover.mjs';
import {
  parseCrossoverQueryOptions,
  sliceFolderCrossoverResponse
} from '../src/modules/keywords/folders-crossover-query.mjs';
import {
  crossoverCache,
  buildFolderCacheKey,
  invalidateFolderCache
} from '../src/lib/cache-registry.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

function makeQueryOpts(overrides = {}) {
  return {
    window: '24h', scope: 'all', sort: 'velocity_desc', page: 1, pageSize: 25,
    q: '', tags: [], tagMode: 'anchors', domain: '', creator: '',
    ...overrides
  };
}

describe('194.1 Option 4A — Zero-Overhead 24h/all vs Conditional 3d pin_3d_metrics CTE', () => {
  it('omits pin_3d_metrics on window=24h/all, keeps 0 pins_daily_metrics inside base_raw/base_pins, and restricts shared-pin escalation to shared_24h_vel', async () => {
    for (const [win, sort, expectedOrderRe] of [
      ['24h', 'velocity_desc', /ORDER BY bp\.fast_vel_24h DESC NULLS LAST,\s*bp\.save_count DESC NULLS LAST,\s*bp\.pin_id ASC/i],
      ['24h', 'repins_24h_desc', /ORDER BY bp\.fast_repins_24h DESC NULLS LAST,\s*bp\.repin_count DESC NULLS LAST,\s*bp\.pin_id ASC/i],
      ['all', 'velocity_desc', /ORDER BY bp\.save_count DESC NULLS LAST,\s*bp\.pin_id ASC/i],
      ['all', 'repins_24h_desc', /ORDER BY bp\.repin_count DESC NULLS LAST,\s*bp\.pin_id ASC/i]
    ]) {
      const sql = createMockSql(() => []);
      await queryAggregatedFolderPins(sql, 42, 2, {
        queryOpts: makeQueryOpts({ window: win, sort }),
        totalKeywords: 3
      });
      assert.equal(sql.calls.length, 1);
      const q = sql.calls[0].sql;
      const baseRawIdx = q.indexOf('base_raw AS MATERIALIZED');
      const sharedIdx = q.indexOf('shared_24h_vel AS MATERIALIZED');
      const basePinsIdx = q.indexOf('base_pins AS MATERIALIZED');
      const pagedIdx = q.indexOf('paged_pins AS MATERIALIZED');
      assert.ok(baseRawIdx > 0 && sharedIdx > baseRawIdx && basePinsIdx > sharedIdx && pagedIdx > basePinsIdx, `Expected base_raw -> shared_24h_vel -> base_pins -> paged_pins for ${win}/${sort}`);
      const prePagedSql = q.slice(0, pagedIdx);
      assert.equal(q.includes('pin_3d_metrics'), false, `${win}/${sort} must omit pin_3d_metrics CTE completely`);
      assert.equal(/pins_daily_metrics/i.test(q.slice(baseRawIdx, sharedIdx)), false, `${win}/${sort} base_raw must have 0 pins_daily_metrics scans`);
      assert.equal(/pins_daily_metrics/i.test(q.slice(basePinsIdx, pagedIdx)), false, `${win}/${sort} base_pins..paged_pins must have 0 pins_daily_metrics scans`);
      assert.match(q.slice(sharedIdx, basePinsIdx), /WHERE br\.needs_shared_24h_esc/i, `${win}/${sort} shared_24h_vel must escalate strictly for shared/unconsolidated pins`);
      assert.match(prePagedSql, /NULL::bigint AS fast_gains_3d/i);
      assert.match(prePagedSql, /NULL::bigint AS fast_repins_3d/i);
      assert.match(q, expectedOrderRe);
      assert.equal(/_sql_paginated/i.test(q), false, 'Legacy _sql_paginated SQL column must be removed');
    }

    // Warm-summary skipSummary=true on window=all omits shared_24h_vel completely (0 pre-paged pins_daily_metrics)
    const warmAllSql = createMockSql(() => []);
    await queryAggregatedFolderPins(warmAllSql, 42, 2, {
      queryOpts: makeQueryOpts({ window: 'all', sort: 'velocity_desc' }),
      skipSummary: true
    });
    const wq = warmAllSql.calls[0].sql;
    assert.equal(wq.includes('shared_24h_vel'), false);
    assert.equal(/pins_daily_metrics/i.test(wq.slice(0, wq.indexOf('paged_pins AS MATERIALIZED'))), false);
  });

  it('emits 30-day ws_anchor_date-gated pin_3d_metrics CTE on window=3d (single UMP join, full parity, 3d ORDER BY & campaign_summary 3d totals)', async () => {
    const capture3d = async (sort) => {
      const sql = createMockSql(() => []);
      await queryAggregatedFolderPins(sql, 42, 2, {
        queryOpts: makeQueryOpts({ window: '3d', sort }),
        totalKeywords: 4
      });
      return sql.calls[0].sql;
    };

    const qSaves = await capture3d('velocity_desc');
    const qRepins = await capture3d('repins_24h_desc');

    const combIdx = qSaves.indexOf('combined_pins AS');
    const baseRawIdx = qSaves.indexOf('base_raw AS');
    const p3Idx = qSaves.indexOf('pin_3d_metrics AS');
    const basePinsIdx = qSaves.indexOf('base_pins AS MATERIALIZED');
    const sumIdx = qSaves.indexOf('campaign_summary AS MATERIALIZED');
    const pagedIdx = qSaves.indexOf('paged_pins AS MATERIALIZED');
    assert.ok(combIdx > 0 && baseRawIdx > combIdx && p3Idx > baseRawIdx && basePinsIdx > p3Idx && sumIdx > basePinsIdx && pagedIdx > sumIdx,
      'pin_3d_metrics must sit strictly between base_raw and base_pins (single UMP join feeding both campaign_summary and paged_pins)');

    // Strict 30-day PK window (matching queryAnchoredPinWindowMetrics) + WS1===WSN per-workspace anchor isolation
    assert.match(qSaves, /pdm\.recorded_date\s*>=\s*GREATEST\(\(\(NOW\(\)\s+AT\s+TIME\s+ZONE\s+'UTC'\)::date\s*-\s*30\),\s*COALESCE\(br\.ws_anchor_date,\s*DATE\s+'1970-01-01'\)\)/i);
    // PR #44: dead domain_facts join and retired signal columns must be completely absent
    assert.equal(/domain_facts|is_breakout_baby_domain/i.test(qSaves), false, 'Dead domain_facts join & is_breakout_baby_domain must be removed');

    // Tombstone, Day-1, true >= 3d span, >= 10,000,001 ceiling & canonical hydration-jump Rules 1-5 parity
    const cteSql = createMockSql(() => []);
    await cteSql`WITH ${buildCrossoverPin3dMetricsCteSql(cteSql)} SELECT * FROM pin_3d_metrics`;
    const p3Sql = cteSql.calls[0].sql;
    assert.match(p3Sql, /WHERE NOT br\.is_deleted/i, 'Must exclude tombstoned pins via base_raw.is_deleted');
    assert.equal(/JOIN\s+universal_master_pins/i.test(p3Sql), false, 'pin_3d_metrics must reuse base_raw with zero redundant UMP join');
    assert.match(p3Sql, /p3\.latest_saves_date\s*<=\s*p3\.ws_anchor_date/i, 'Must return NULL on Day-1 saves');
    assert.match(p3Sql, /p3\.latest_repins_date\s*<=\s*p3\.ws_anchor_date/i, 'Must return NULL on Day-1 repins');
    assert.match(p3Sql, /pa3\.s_dates\[i\]\s*<=\s*\(pa3\.s_dates\[1\]\s*-\s*3\)/i, 'Must enforce true >= 3d save span');
    assert.match(p3Sql, /pa3\.r_dates\[i\]\s*<=\s*\(pa3\.r_dates\[1\]\s*-\s*3\)/i, 'Must enforce true >= 3d repin span');
    assert.match(p3Sql, /p3\.base_saves_3d_date\s*>\s*\(p3\.latest_saves_date\s*-\s*3\)/i);
    assert.match(p3Sql, /p3\.base_repins_3d_date\s*>\s*\(p3\.latest_repins_date\s*-\s*3\)/i);
    assert.match(p3Sql, /10000001[\s\S]*mid_save_ceil[\s\S]*1\.35[\s\S]*2\.5[\s\S]*2500[\s\S]*2000/i, 'Must enforce 10M+ ceiling & canonical save hydration jump rules');
    assert.match(p3Sql, /10000001[\s\S]*mid_repin_ceil[\s\S]*base_repins_3d_hydrated/i, 'Must enforce 10M+ ceiling & canonical repin hydration jump rules');
    assert.match(p3Sql, /GREATEST\(0,\s*p3\.latest_saves\s*-\s*p3\.base_saves_3d\)::bigint\s+END\s+AS\s+fast_gains_3d/i);
    assert.match(p3Sql, /GREATEST\(0,\s*p3\.latest_repins\s*-\s*p3\.base_repins_3d\)::bigint\s+END\s+AS\s+fast_repins_3d/i);

    // Join wiring, ORDER BY wiring & campaign_summary 3d totals
    assert.match(qSaves, /LEFT JOIN pin_3d_metrics p3m ON p3m\.pin_id = br\.pin_id/i);
    assert.match(qSaves, /p3m\.fast_gains_3d,\s*p3m\.fast_repins_3d/i);
    assert.match(qSaves, /ORDER BY bp\.fast_gains_3d DESC NULLS LAST,\s*bp\.fast_vel_24h DESC NULLS LAST,\s*bp\.save_count DESC NULLS LAST,\s*bp\.pin_id ASC/i);
    assert.match(qRepins, /ORDER BY bp\.fast_repins_3d DESC NULLS LAST,\s*bp\.fast_repins_24h DESC NULLS LAST,\s*bp\.repin_count DESC NULLS LAST,\s*bp\.pin_id ASC/i);
    assert.match(qSaves, /AS saves_3d_total,[\s\S]*AS saves_3d_cov,[\s\S]*AS repins_3d_total,[\s\S]*AS repins_3d_cov/i);
  });
});

describe('194.2 Campaign-Wide 3d KPIs & useSqlFullSummary Parity', () => {
  const baseFolder = { id: 194, workspace_id: 2, name: 'WS2 3d Option4A', created_at: '2026-10-01T00:00:00Z' };
  const baseKws = [{ id: 1, keyword: 'autumn porch' }];
  const makePin = (id, saves, vel, g3, r3) => ({
    pin_id: String(id), title: `Pin ${id}`, domain: 'porch.example',
    save_count: saves, repin_count: Math.round(saves / 5),
    daily_save_velocity: vel, delta_saves_24h: vel, delta_repins_24h: Math.round(vel / 4),
    gains_3d: g3, repins_gains_3d: r3,
    first_discovered_at: '2026-11-01T00:00:00Z', pin_first_seen_at: '2026-11-01T00:00:00Z', ws_anchor_date: '2026-11-01',
    rankings: [{ keyword_id: 1, keyword: 'autumn porch', rank_position: 1, is_displaced: false }]
  });

  it('uses campaign-wide saves_3d_total + repins_3d_total on BOTH multi-page and single-page campaigns (including 0 ceiling suppression)', async () => {
    // 1. Multi-page campaign: 100 total pins, current page has only 2 pins summing 250 saves / 40 repins
    const multiPage = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: baseFolder, folderKeywords: baseKws, totalKeywords: 1, workspaceId: 2,
      pinRows: [makePin(994000000001, 800, 30, 150, 25), makePin(994000000002, 700, 20, 100, 15)],
      repinWindowRows: [
        { pin_id: '994000000001', distinct_save_days: 5, distinct_repin_days: 5, save_span_days: 4, repin_span_days: 4, ws_gains_3d: 150, repins_3d: 25 },
        { pin_id: '994000000002', distinct_save_days: 5, distinct_repin_days: 5, save_span_days: 4, repin_span_days: 4, ws_gains_3d: 100, repins_3d: 15 }
      ],
      todayUtcDate: '2026-12-10',
      sqlFilteredTotal: 100,
      sqlSummary: {
        total_unique_pins: 100, unique_creative_pins_count: 95, active_pins_count: 80, vault_pins_count: 20,
        saves_24h_total: 4200, saves_24h_cov: 90, repins_24h_total: 810, repins_24h_cov: 85,
        saves_3d_total: 12500, saves_3d_cov: 84, repins_3d_total: 3100, repins_3d_cov: 72,
        total_saves_all: 90000, total_repins_all: 18000
      }
    });
    assert.deepEqual(
      multiPage.summary.multi_window_gains['3d'],
      { saves: 12500, repins: 3100, saves_coverage: 84, repins_coverage: 72 },
      'Multi-page 3d KPI must reflect full campaign_summary, NOT the 2-pin current page'
    );

    // 2. Single-page campaign (total_unique_pins === allPins.length === 2): useSqlFullSummary MUST STILL trust sqlSummary
    const singlePage = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: baseFolder, folderKeywords: baseKws, totalKeywords: 1, workspaceId: 2,
      pinRows: [makePin(994000000011, 500, 10, null, null), makePin(994000000012, 400, 5, null, null)],
      todayUtcDate: '2026-12-10',
      sqlFilteredTotal: 2,
      sqlSummary: {
        total_unique_pins: 2, unique_creative_pins_count: 2, active_pins_count: 2, vault_pins_count: 0,
        saves_24h_total: 15, saves_24h_cov: 2, repins_24h_total: 4, repins_24h_cov: 2,
        saves_3d_total: 420, saves_3d_cov: 2, repins_3d_total: 95, repins_3d_cov: 2,
        total_saves_all: 900, total_repins_all: 180
      }
    });
    assert.deepEqual(
      singlePage.summary.multi_window_gains['3d'],
      { saves: 420, repins: 95, saves_coverage: 2, repins_coverage: 2 },
      'Single-page campaign (total_unique_pins === allPins.length) must trust sqlSummary 3d totals'
    );

    // 3. Zero-gain ceiling-suppressed campaign preserves numeric 0 (not treated as nullish)
    const zeroSuppressed = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: baseFolder, folderKeywords: baseKws, totalKeywords: 1, workspaceId: 2,
      pinRows: [makePin(994000000021, 10000001, 0, 0, 0)],
      todayUtcDate: '2026-12-10',
      sqlFilteredTotal: 1,
      sqlSummary: {
        total_unique_pins: 1, unique_creative_pins_count: 1, active_pins_count: 1,
        saves_24h_total: 0, saves_24h_cov: 1, repins_24h_total: 0, repins_24h_cov: 1,
        saves_3d_total: 0, saves_3d_cov: 1, repins_3d_total: 0, repins_3d_cov: 1,
        total_saves_all: 10000001, total_repins_all: 2000000
      }
    });
    assert.deepEqual(zeroSuppressed.summary.multi_window_gains['3d'], { saves: 0, repins: 0, saves_coverage: 1, repins_coverage: 1 });

    // 4. Single-page === multi-page sqlSummary SSOT parity (zero preferAnchoredPage24hSaves JS override)
    const parityPinRows = [
      makePin(994000000031, 1921, 921, null, null),
      makePin(994000000032, 10000001, 0, 0, 0)
    ];
    const makeParitySummary = (total) => ({
      total_unique_pins: total, unique_creative_pins_count: total, active_pins_count: total,
      saves_24h_total: 0, saves_24h_cov: 1, repins_24h_total: 0, repins_24h_cov: 1,
      saves_3d_total: null, saves_3d_cov: 0, repins_3d_total: null, repins_3d_cov: 0,
      total_saves_all: 10001922, total_repins_all: 2000384
    });
    const singlePageSsot = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: baseFolder, folderKeywords: baseKws, totalKeywords: 1, workspaceId: 2,
      pinRows: parityPinRows, todayUtcDate: '2026-12-10', sqlFilteredTotal: 2, sqlSummary: makeParitySummary(2)
    });
    const multiPageSsot = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: baseFolder, folderKeywords: baseKws, totalKeywords: 1, workspaceId: 2,
      pinRows: parityPinRows, todayUtcDate: '2026-12-10', sqlFilteredTotal: 50, sqlSummary: makeParitySummary(50)
    });
    assert.deepEqual(singlePageSsot.summary.multi_window_gains['24h'], { saves: 0, repins: 0, saves_coverage: 1, repins_coverage: 1 });
    assert.deepEqual(singlePageSsot.summary.multi_window_gains['3d'], { saves: null, repins: null, saves_coverage: 0, repins_coverage: 0 });
    assert.deepEqual(singlePageSsot.summary.multi_window_gains['24h'], multiPageSsot.summary.multi_window_gains['24h']);
    assert.deepEqual(singlePageSsot.summary.multi_window_gains['3d'], multiPageSsot.summary.multi_window_gains['3d']);
    assert.equal(singlePageSsot.all_pins[0].daily_save_velocity, 921, 'Per-pin P1-13 anchored velocity remains intact on row');

    // 5. Multi-page window=24h/all (sqlSummary 3d is NULL) MUST return null/0 instead of leaking a 2-pin page sum
    const multiPage24h = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: baseFolder, folderKeywords: baseKws, totalKeywords: 1, workspaceId: 2,
      pinRows: [makePin(994000000041, 800, 30, 150, 25), makePin(994000000042, 700, 20, 100, 15)],
      repinWindowRows: [
        { pin_id: '994000000041', distinct_save_days: 5, distinct_repin_days: 5, save_span_days: 4, repin_span_days: 4, ws_gains_3d: 150, repins_3d: 25 },
        { pin_id: '994000000042', distinct_save_days: 5, distinct_repin_days: 5, save_span_days: 4, repin_span_days: 4, ws_gains_3d: 100, repins_3d: 15 }
      ],
      todayUtcDate: '2026-12-10',
      sqlFilteredTotal: 100,
      sqlSummary: {
        total_unique_pins: 100, unique_creative_pins_count: 95, active_pins_count: 80, vault_pins_count: 20,
        saves_24h_total: 4200, saves_24h_cov: 90, repins_24h_total: 810, repins_24h_cov: 85,
        saves_3d_total: null, saves_3d_cov: 0, repins_3d_total: null, repins_3d_cov: 0,
        total_saves_all: 90000, total_repins_all: 18000
      }
    });
    assert.deepEqual(
      multiPage24h.summary.multi_window_gains['3d'],
      { saves: null, repins: null, saves_coverage: 0, repins_coverage: 0 },
      'Multi-page 24h/all response must NEVER fall back to summing only the current page into campaign-wide 3d KPI'
    );
  });
});

describe('194.3 Clean-Slate Zero-Shim — Zero !_sql_paginated / _unpaginatedBase & Fatal PG Rethrow', () => {
  it('sliceFolderCrossoverResponse projects SQL page order verbatim without JS filtering/re-sorting', () => {
    const rawSnapshot = {
      _crossover_schema_v: 10,
      _sql_filtered_total: 40,
      folder: { id: 194, name: 'Zero Shim', metadata: { status: 'active', taxonomy_refresh_days: 7, secret_blob: 'drop_me' }, items: [{ id: 1 }] },
      summary: { total_unique_pins: 40 },
      top_creators: [],
      all_pins: [
        { pin_id: '200000000002', title: 'Lower Saves First (SQL 3d order)', save_count: 100, gains_3d: 900, has_active_rank: false, has_vault_rank: true, rankings: [], visual_annotations: ['Autumn'] },
        { pin_id: '200000000001', title: 'Higher Saves Second (SQL 3d order)', save_count: 5000, gains_3d: 20, has_active_rank: true, has_vault_rank: false, rankings: [], visual_annotations: ['Spring'] }
      ]
    };

    // Even with restrictive scope/tag/sort opts & NO _sql_paginated flag, sliceFolderCrossoverResponse NEVER re-filters or re-sorts in JS
    const projected = sliceFolderCrossoverResponse(rawSnapshot, parseCrossoverQueryOptions({
      window: '3d', scope: 'active_only', sort: 'saves_desc', tag: 'nonexistent_tag', page: 2, page_size: 10
    }));
    assert.deepEqual(projected.all_pins.map((p) => p.pin_id), ['200000000002', '200000000001'], 'Must preserve SQL row order without JS re-sorting or filtering');
    assert.deepEqual(projected.pagination, { page: 2, page_size: 10, total: 40, total_filtered: 40, total_pages: 4, has_prev: true, has_next: true });
    assert.equal('items' in projected.folder, false);
    assert.deepEqual(projected.folder.metadata, { taxonomy_refresh_days: 7 });
  });

  it('calculateFolderCrossover never stores _unpaginatedBase, queries SQL per distinct viewKey, caches repeat hits, and rethrows fatal PG SQL errors', async () => {
    invalidateFolderCache(194, 2);
    let aggCalls = 0;
    const sql = createMockSql((q) => {
      if (/FROM keyword_folders kf/i.test(q)) return [{ id: 194, workspace_id: 2, name: 'No Base Cache', metadata: {} }];
      if (/FROM keyword_folder_items i/i.test(q)) return [{ id: 1, keyword: 'fall wreath' }];
      if (/AS pin_graph_seeds_count/i.test(q)) return [{ pin_graph_seeds_count: 1, promoted_ads_count: 0, pinned_domain_count: 0, creator_count: 0 }];
      if (/FROM combined_pins cp/i.test(q)) {
        aggCalls += 1;
        return [{
          pin_id: '994100000001', title: 'Fall Wreath Pin', domain: 'wreath.example', save_count: 300,
          daily_save_velocity: 12, rankings: [{ keyword_id: 1, keyword: 'fall wreath', rank_position: 1, is_displaced: false }],
          _filtered_total: 1,
          _sql_summary: { total_unique_pins: 1, active_pins_count: 1, saves_3d_total: 65, saves_3d_cov: 1, repins_3d_total: 14, repins_3d_cov: 1, total_saves_all: 300, total_repins_all: 40 }
        }];
      }
      return [];
    });

    try {
      const r24 = await calculateFolderCrossover(sql, 194, { workspaceId: 2, window: '24h', page: 1, page_size: 10 });
      assert.equal(aggCalls, 1);
      const cachedMeta = crossoverCache.get(buildFolderCacheKey(194, 2));
      assert.ok(cachedMeta, 'Lightweight folder meta must be cached');
      assert.equal('_unpaginatedBase' in cachedMeta, false, 'crossoverCache meta must NEVER store _unpaginatedBase');

      // Repeat hit on same viewKey -> 0 additional DB hits
      await calculateFolderCrossover(sql, 194, { workspaceId: 2, window: '24h', page: 1, page_size: 10 });
      assert.equal(aggCalls, 1);

      // Switching to window=3d executes SQL with pin_3d_metrics CTE (not stale JS slice!)
      const r3d = await calculateFolderCrossover(sql, 194, { workspaceId: 2, window: '3d', page: 1, page_size: 10 });
      assert.equal(aggCalls, 2);
      assert.deepEqual([r24.window, r3d.window, r3d.summary.multi_window_gains['3d'].saves, r3d.summary.multi_window_gains['3d'].repins], ['24h', '3d', 65, 14]);
      const aggSqlTexts = sql.calls.filter((c) => /FROM combined_pins cp/i.test(c.sql)).map((c) => c.sql);
      assert.equal(aggSqlTexts[0].includes('pin_3d_metrics'), false);
      assert.equal(aggSqlTexts[1].includes('pin_3d_metrics'), true);

      // Fatal PG error (42P01) in aux counts .catch MUST rethrow via isFatalPgSqlError
      invalidateFolderCache(195, 2);
      const fatalAuxSql = createMockSql((q) => {
        if (/FROM keyword_folders kf/i.test(q)) return [{ id: 195, workspace_id: 2, name: 'Fatal Aux', metadata: {} }];
        if (/FROM keyword_folder_items i/i.test(q)) return [{ id: 1, keyword: 'fall wreath' }];
        if (/AS pin_graph_seeds_count/i.test(q)) throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
        return [];
      });
      await assert.rejects(() => calculateFolderCrossover(fatalAuxSql, 195, { workspaceId: 2, refresh: true }), { code: '42P01' });
    } finally {
      invalidateFolderCache(194, 2);
      invalidateFolderCache(195, 2);
    }
  });

  it('locks buildCrossoverSqlOrderBy + buildCrossoverSqlFilterWhere for all 3d and modifier-tag edge cases', async () => {
    const m = createMockSql(() => []);
    await m`SELECT 1 FROM base_pins bp WHERE ${buildCrossoverSqlFilterWhere(m, parseCrossoverQueryOptions({ scope: 'newborn_only', tag: 'ceramic vases', tag_mode: 'modifiers', q: 'https://www.pinterest.com/pin/123456789012/' }))} ORDER BY ${buildCrossoverSqlOrderBy(m, 'repins_24h_desc', '3d')}`;
    const q = m.calls[0].sql;
    assert.match(q, /bp\.is_newborn_tracked = TRUE/i);
    assert.match(q, /bp\.modifier_blob LIKE/i);
    assert.match(q, /OR bp\.pin_id =/i);
    assert.ok(m.calls[0].values.includes('123456789012'));
    assert.match(q, /ORDER BY bp\.fast_repins_3d DESC NULLS LAST,\s*bp\.fast_repins_24h DESC NULLS LAST,\s*bp\.repin_count DESC NULLS LAST,\s*bp\.pin_id ASC/i);
  });
});
