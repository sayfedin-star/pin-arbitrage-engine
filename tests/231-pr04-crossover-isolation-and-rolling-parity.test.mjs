/**
 * tests/231-pr04-crossover-isolation-and-rolling-parity.test.mjs
 *
 * PR-04 Wave 2D Behavioral Contract Suite (`<= 450 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. `V-01`: Multi-WS Crossover `ump` velocity isolation via Two-Tier sibling `shared_24h_vel AS MATERIALIZED`.
 *  2. `V-22`: Rolling-window parity across `workspace-gains-lateral-sql.mjs` (mid-window `LEAD` jump,
 *     staleness, gap), `workspace-velocity-3d-sql.mjs` (non-NULL ceilings, fail-closed `blockNullAnchor`,
 *     3d staleness/gap), and `math-rolling-gains.mjs` (hydrated `0->0`, mid-window jump, staleness, gap).
 *  3. `V-15`: Campaign Crossover nullable `save_count`/`repin_count`/`comment_count`, duplicate merge,
 *     and all-NULL `total_saves_all`/`total_repins_all`/`top_creators.total_saves` preservation.
 *  4. `V-19` Backend: `serp-dossier-service.mjs` nullable `comment_count` & `share_count` preservation.
 *  5. `P2 #2` & `P2 #7`: Symmetric `creatorIsPersonalSql` (`'GL'` `trends_cache`), SSOT constants across
 *     `folders-crossover-helpers.mjs` & `pulse-single-pass-helpers.mjs`, and `watchlist-helpers.mjs` `365`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DAILY_VELOCITY_CAP,
  MAX_24H_VELOCITY_STALENESS_DAYS,
  MAX_3D_BASELINE_GAP_DAYS,
  MAX_3D_GAINS_STALENESS_DAYS,
  MAX_7D_BASELINE_GAP_DAYS,
  MAX_7D_GAINS_STALENESS_DAYS,
  PINTEREST_METRIC_CEILING,
  ROLLING_GAINS_3D_MIN_SPAN_DAYS,
  ROLLING_GAINS_7D_MIN_SPAN_DAYS
} from '../src/lib/hydration-sql.mjs';
import { calculateRollingGainsFromSnapshots } from '../src/lib/math-rolling-gains.mjs';
import {
  buildWorkspaceGains7dLateralSql,
  buildWorkspaceGains7dSelectSql
} from '../src/modules/workspaces/workspace-gains-lateral-sql.mjs';
import {
  buildWorkspacePin3dMetricsCteSql,
  buildWorkspace3dWindowSelectColsSql
} from '../src/modules/workspaces/workspace-velocity-3d-sql.mjs';
import { computeCreatorActivityMeta } from '../src/modules/workspaces/watchlist-helpers.mjs';
import {
  buildCampaignSummaryCtesSql,
  buildCrossoverBaseFlagsExprSql,
  buildCrossoverShared24hVelCteSql
} from '../src/modules/keywords/folders-crossover-page-sql.mjs';
import { queryAggregatedFolderPins, queryFolderOverviewAuxCounts } from '../src/modules/keywords/folders-crossover-sql.mjs';
import { parseCrossoverQueryOptions } from '../src/modules/keywords/folders-crossover-query.mjs';
import { buildNormalizedCatalogPins } from '../src/modules/keywords/folders-crossover-pins.mjs';
import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import { extractAuthenticRowGains } from '../src/modules/keywords/folders-crossover-helpers.mjs';
import { fetchCreatorEnrichment } from '../src/modules/keywords/folders-crossover-enrichment.mjs';
import { getKeywordSERPComparison } from '../src/modules/keywords/serp-dossier-service.mjs';
import { buildPulse3dGainsLateralFrag } from '../src/modules/pulse/pulse-single-pass-helpers.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

describe('231.1 V-01 Multi-WS Crossover Velocity Isolation (Two-Tier shared_24h_vel)', () => {
  it('blocks global ump velocity reads on shared or unverified pins and escalates strictly via sibling shared_24h_vel AS MATERIALIZED', async () => {
    const flagsSql = createMockSql(() => []);
    await flagsSql`SELECT ${buildCrossoverBaseFlagsExprSql(flagsSql, { livePinSql: flagsSql`(ump.pin_status = 'live')` })}`;
    const fText = flagsSql.calls[0].sql;
    const sharedPredRe = /ump\.first_discovered_at IS NULL OR ump\.last_scraped_at IS NULL OR \(cp\.ws_anchor_date\)::date > \(ump\.first_discovered_at AT TIME ZONE 'UTC'\)::date/i;
    assert.match(fText, sharedPredRe, 'Must detect shared/unverified pins where ws_anchor_date > first_discovered_at::date');
    assert.match(fText, /AS needs_shared_24h_esc/i, 'Must project needs_shared_24h_esc flag');
    assert.match(fText, /WHEN \(NOT \(ump\.pin_status = 'live'\)\) OR [\s\S]* OR \(ump\.first_discovered_at IS NULL[\s\S]*\) THEN NULL::double precision[\s\S]*AS fast_vel_24h/i);
    assert.match(fText, /WHEN \(NOT \(ump\.pin_status = 'live'\)\) OR [\s\S]* OR \(ump\.first_discovered_at IS NULL[\s\S]*\) THEN NULL::bigint[\s\S]*AS fast_repins_24h/i);

    const cteSql = createMockSql(() => []);
    await cteSql`WITH ${buildCrossoverShared24hVelCteSql(cteSql)} SELECT * FROM shared_24h_vel`;
    const cText = cteSql.calls[0].sql;
    assert.match(cText, /shared_24h_vel AS MATERIALIZED \(/i);
    assert.match(cText, /ws_s24\.daily_save_velocity AS shared_vel_24h/i);
    assert.match(cText, /ws_s24\.delta_repins_24h AS shared_repins_24h/i);
    assert.match(cText, /WHERE br\.needs_shared_24h_esc/i);
    assert.match(cText, /pdm\.recorded_date >= ws_gate\.anchor_date/i);
    assert.match(cText, /\(br\.ws_anchor_date\)::date AS anchor_date/i);

    // Full query wires base_raw -> shared_24h_vel -> base_pins with 0 PDM inside base_raw or base_pins
    const fullSql = createMockSql(() => []);
    await queryAggregatedFolderPins(fullSql, 88, 2, {
      queryOpts: parseCrossoverQueryOptions({ window: '24h', sort: 'velocity_desc', page: 1, page_size: 25 })
    });
    const q = fullSql.calls[0].sql;
    const rawIdx = q.indexOf('base_raw AS MATERIALIZED');
    const s24Idx = q.indexOf('shared_24h_vel AS MATERIALIZED');
    const bpIdx = q.indexOf('base_pins AS MATERIALIZED');
    const sumIdx = q.indexOf('campaign_summary AS MATERIALIZED');
    assert.ok(rawIdx > 0 && s24Idx > rawIdx && bpIdx > s24Idx && sumIdx > bpIdx);
    assert.equal(/pins_daily_metrics/i.test(q.slice(rawIdx, s24Idx)), false, 'base_raw must not scan pins_daily_metrics');
    assert.equal(/pins_daily_metrics/i.test(q.slice(bpIdx, sumIdx)), false, 'base_pins must not scan pins_daily_metrics (PG16 plan lock)');
    assert.match(q, /CASE WHEN br\.needs_shared_24h_esc THEN s24\.shared_vel_24h ELSE br\.fast_vel_24h END AS fast_vel_24h/i);
    assert.match(q, /CASE WHEN br\.needs_shared_24h_esc THEN s24\.shared_repins_24h ELSE br\.fast_repins_24h END AS fast_repins_24h/i);
    assert.match(q, /LEFT JOIN shared_24h_vel s24 ON s24\.pin_id = br\.pin_id/i);

    // skipSummary=true skips shared_24h_vel on non-24h sorts (saves_desc, window='all') but keeps it for 24h velocity/overlap sorts
    for (const [win, sort, expectS24] of [
      ['all', 'velocity_desc', false],
      ['24h', 'saves_desc', false],
      ['24h', 'velocity_desc', true],
      ['all', 'overlap_desc', true]
    ]) {
      const m = createMockSql(() => []);
      await queryAggregatedFolderPins(m, 88, 2, {
        queryOpts: parseCrossoverQueryOptions({ window: win, sort }),
        skipSummary: true
      });
      assert.equal(m.calls[0].sql.includes('shared_24h_vel AS MATERIALIZED'), expectS24, `skipSummary=true ${win}/${sort} shared_24h_vel=${expectS24}`);
    }
  });
});

describe('231.2 V-22 Rolling-Window Parity (7d Lateral SQL, 3d SQL & JS Math)', () => {
  it('enforces single-pass LEAD mid-window hydration jump, staleness, and gap bounds in 7d lateral + select SQL', async () => {
    assert.deepEqual(
      [ROLLING_GAINS_3D_MIN_SPAN_DAYS, ROLLING_GAINS_7D_MIN_SPAN_DAYS, MAX_3D_GAINS_STALENESS_DAYS, MAX_7D_GAINS_STALENESS_DAYS, MAX_3D_BASELINE_GAP_DAYS, MAX_7D_BASELINE_GAP_DAYS],
      [3, 7, 7, 3, 14, 10]
    );

    const sql = createMockSql(() => []);
    await sql`SELECT ${buildWorkspaceGains7dSelectSql(sql, {})} FROM paged_ctp p ${buildWorkspaceGains7dLateralSql(sql, {})}`;
    const q = sql.calls[0].sql;
    assert.match(q, /LEAD\(pdm_in\.recorded_date\) OVER w_desc AS prev_date/i);
    assert.match(q, /LEAD\(pdm_in\.save_count\) OVER w_desc AS prev_saves/i);
    assert.match(q, /LEAD\(pdm_in\.is_hydrated\) OVER w_desc AS prev_hyd/i);
    assert.match(q, /WINDOW w_desc AS \(ORDER BY pdm_in\.recorded_date DESC\)/i);
    assert.match(q, /MAX\(CASE WHEN pdm_w\.recorded_date <= \(pdm_w\.latest_date - 7\) THEN pdm_w\.recorded_date END\) OVER \(\) AS base_date_7d_w/i);
    assert.match(q, /FILTER \(WHERE pdm\.base_date_7d_w IS NOT NULL AND pdm\.prev_date IS NOT NULL AND pdm\.prev_date >= pdm\.base_date_7d_w\), FALSE\) AS mid_hyd_7d/i);
    assert.match(q, /COALESCE\(s\.mid_hyd_7d, FALSE\)/i);
    assert.match(q, /\(s\.latest_date IS NULL OR s\.latest_date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 3\)\) AS is_stale_7d/i);
    assert.match(q, /\(s\.latest_date IS NOT NULL AND s\.base_date_7d IS NOT NULL AND \(s\.latest_date - s\.base_date_7d\) > 10\) AS has_gap_exceeded_7d/i);
    assert.match(q, /COALESCE\(ws_span\.is_stale_7d, FALSE\) OR COALESCE\(ws_span\.has_gap_exceeded_7d, FALSE\) THEN NULL::bigint/i);

    assert.throws(() => buildWorkspaceGains7dLateralSql(sql, { pinIdExpr: 'p.pin_id; DROP TABLE x' }), /Invalid SQL/i);
    assert.throws(() => buildWorkspaceGains7dSelectSql(sql, { outputAlias: 'gains; --' }), /Invalid SQL/i);
  });

  it('defaults workspace-velocity-3d-sql blockNullAnchor=true, makes 24h ceiling flags non-NULL, and enforces 3d staleness & gap bounds', async () => {
    const defaultCols = buildWorkspace3dWindowSelectColsSql();
    assert.match(defaultCols, /\(afp\.ws_anchor_date IS NULL OR pb\.latest_saves_date <= afp\.ws_anchor_date\)/i, 'Default blockNullAnchor must fail closed on NULL anchor');
    assert.match(defaultCols, /\(afp\.ws_anchor_date IS NOT NULL AND pb\.latest_saves_date > afp\.ws_anchor_date\)/i);
    assert.match(defaultCols, /\(COALESCE\(afp\.ump_save_count, 0\) >= 10000001 OR COALESCE\(pb\.latest_saves, 0\) >= 10000001 OR COALESCE\(pb\.prev_saves, 0\) >= 10000001\) AS has_save_ceiling_24h/i);
    assert.match(defaultCols, /\(COALESCE\(afp\.ump_repin_count, 0\) >= 10000001 OR COALESCE\(pb\.latest_repins, 0\) >= 10000001 OR COALESCE\(pb\.prev_repins, 0\) >= 10000001\) AS has_repin_ceiling_24h/i);
    assert.match(defaultCols, /\(pb\.latest_saves_date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 7\)\)/i, '3d saves must reject >7d stale snapshots');
    assert.match(defaultCols, /\(\(pb\.latest_saves_date - pb\.base_saves_3d_date\) > 14\)/i, '3d saves must reject >14d baseline gaps');

    const p3Sql = createMockSql(() => []);
    await p3Sql`WITH ${buildWorkspacePin3dMetricsCteSql(p3Sql)} SELECT * FROM pin_3d_metrics`;
    const p3Text = p3Sql.calls[0].sql;
    assert.match(p3Text, /\(p3\.latest_saves_date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 7\)\)/i);
    assert.match(p3Text, /\(\(p3\.latest_saves_date - p3\.base_saves_3d_date\) > 14\)/i);
    assert.match(p3Text, /\(p3\.latest_repins_date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 7\)\)/i);
    assert.match(p3Text, /\(\(p3\.latest_repins_date - p3\.base_repins_3d_date\) > 14\)/i);
  });

  it('reconciles math-rolling-gains.mjs with 7d SQL (hydrated 0->0, mid-window jump, staleness, gap)', () => {
    const hydFlat = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-12-01', save_count: 0, repin_count: 0, is_hydrated: true },
      { recorded_date: '2026-12-08', save_count: 0, repin_count: 0, is_hydrated: true }
    ], '2026-12-08');
    assert.equal(hydFlat.gains_7d, 0);

    const unhydLatest = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-12-01', save_count: 0, repin_count: 0, is_hydrated: true },
      { recorded_date: '2026-12-08', save_count: 0, repin_count: 0, is_hydrated: false }
    ], '2026-12-08');
    assert.equal(unhydLatest.gains_7d, null);

    const midHyd = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-12-01', save_count: 100, repin_count: 10, is_hydrated: true },
      { recorded_date: '2026-12-04', save_count: 0, repin_count: 0, is_hydrated: false },
      { recorded_date: '2026-12-08', save_count: 500, repin_count: 60, is_hydrated: true }
    ], '2026-12-08');
    assert.equal(midHyd.gains_7d, 0);

    const stale10 = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-20', save_count: 100, repin_count: 10, is_hydrated: true },
      { recorded_date: '2026-11-27', save_count: 200, repin_count: 20, is_hydrated: true }
    ], '2026-12-07');
    assert.equal(stale10.gains_7d, null);

    const okGap10 = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-28', save_count: 100, repin_count: 10, is_hydrated: true },
      { recorded_date: '2026-12-08', save_count: 280, repin_count: 30, is_hydrated: true }
    ], '2026-12-08');
    assert.equal(okGap10.gains_7d, 180);

    const overGap11 = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-11-27', save_count: 100, repin_count: 10, is_hydrated: true },
      { recorded_date: '2026-12-08', save_count: 280, repin_count: 30, is_hydrated: true }
    ], '2026-12-08');
    assert.equal(overGap11.gains_7d, null);
  });
});

describe('231.3 V-15 Campaign Crossover Nullable Saves, Repins, Comments & Summary All-Time Totals', () => {
  const folder = { id: 231, workspace_id: 2, name: 'V15 Nullable Camp', created_at: '2026-11-01T00:00:00Z' };
  const kws = [{ id: 1, keyword: 'ceramic mug' }];
  const mkRank = () => [{ keyword_id: 1, keyword: 'ceramic mug', rank_position: 1, is_displaced: false }];

  it('preserves null vs hydrated 0 across buildNormalizedCatalogPins and duplicate row merges', () => {
    const { allPins } = buildNormalizedCatalogPins({
      folder, folderKeywords: kws, totalKeywords: 1,
      pinRows: [
        { pin_id: '231000000001', title: 'Unhydrated Pin', save_count: null, repin_count: null, comment_count: null, rankings: mkRank() },
        { pin_id: '231000000001', title: 'Unhydrated Dup', save_count: null, repin_count: null, comment_count: null, rankings: mkRank() },
        { pin_id: '231000000002', title: 'Hydrated Zero Pin', save_count: 0, repin_count: 0, comment_count: 0, rankings: mkRank() },
        { pin_id: '231000000003', title: 'Null Then Zero', save_count: null, repin_count: null, comment_count: null, rankings: mkRank() },
        { pin_id: '231000000003', title: 'Zero Second Row', save_count: 0, repin_count: 0, comment_count: 3, rankings: mkRank() }
      ],
      displacedRows: [], repinWindowRows: [], todayUtcDate: '2026-12-10'
    });
    const byId = new Map(allPins.map((p) => [p.pin_id, p]));
    assert.deepEqual([byId.get('231000000001').save_count, byId.get('231000000001').repin_count, byId.get('231000000001').comment_count], [null, null, null]);
    assert.deepEqual([byId.get('231000000002').save_count, byId.get('231000000002').repin_count, byId.get('231000000002').comment_count], [0, 0, 0]);
    assert.deepEqual([byId.get('231000000003').save_count, byId.get('231000000003').repin_count, byId.get('231000000003').comment_count], [0, 0, 3]);
  });

  it('emits NULL all-time summary totals & creator total_saves when all pins are unhydrated, and 0 when hydrated 0', async () => {
    const sumSql = createMockSql(() => []);
    await sumSql`WITH ${buildCampaignSummaryCtesSql(sumSql)} SELECT * FROM campaign_summary`;
    const sq = sumSql.calls[0].sql;
    assert.match(sq, /CASE WHEN COUNT\(bp\.save_count\) > 0 THEN SUM\(GREATEST\(0, bp\.save_count\)\)::bigint ELSE NULL::bigint END AS total_saves_all/i);
    assert.match(sq, /COUNT\(bp\.save_count\)::int AS saves_all_cov/i);
    assert.match(sq, /CASE WHEN COUNT\(bp\.repin_count\) > 0 THEN SUM\(GREATEST\(0, bp\.repin_count\)\)::bigint ELSE NULL::bigint END AS total_repins_all/i);
    assert.match(sq, /COUNT\(bp\.repin_count\)::int AS repins_all_cov/i);
    assert.match(sq, /CASE WHEN COUNT\(bp\.save_count\) > 0 THEN SUM\(GREATEST\(0, bp\.save_count\)\)::bigint ELSE NULL::bigint END AS total_saves/i);
    assert.match(sq, /cs_c\.total_saves DESC NULLS LAST/i);

    const allNullMat = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []), folder, folderKeywords: kws, totalKeywords: 1, workspaceId: 2,
      pinRows: [{ pin_id: '231000000011', title: 'Raw', creator_username: 'unhyd_maker', save_count: null, repin_count: null, rankings: mkRank() }],
      sqlFilteredTotal: 1,
      sqlSummary: {
        total_unique_pins: 1, unique_creative_pins_count: 1, active_pins_count: 1,
        total_saves_all: null, saves_all_cov: 0, total_repins_all: null, repins_all_cov: 0,
        top_creators_json: [{ username: 'unhyd_maker', pin_count: 1, total_saves: null, keywords_count: 1 }]
      }
    });
    assert.deepEqual(allNullMat.summary.multi_window_gains.all, { saves: null, repins: null, saves_coverage: 0, repins_coverage: 0 });
    assert.equal(allNullMat.top_creators[0].total_saves, null);

    const hydZeroMat = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []), folder, folderKeywords: kws, totalKeywords: 1, workspaceId: 2,
      pinRows: [{ pin_id: '231000000012', title: 'Zero', creator_username: 'zero_maker', save_count: 0, repin_count: 0, rankings: mkRank() }],
      sqlFilteredTotal: 1,
      sqlSummary: {
        total_unique_pins: 1, unique_creative_pins_count: 1, active_pins_count: 1,
        total_saves_all: 0, saves_all_cov: 1, total_repins_all: 0, repins_all_cov: 1,
        top_creators_json: [{ username: 'zero_maker', pin_count: 1, total_saves: 0, keywords_count: 1 }]
      }
    });
    assert.deepEqual(hydZeroMat.summary.multi_window_gains.all, { saves: 0, repins: 0, saves_coverage: 1, repins_coverage: 1 });
    assert.equal(hydZeroMat.top_creators[0].total_saves, 0);
  });
});

describe('231.4 V-19 Backend SERP Dossier Nullable comment_count & share_count', () => {
  it('preserves null for unmeasured comment_count/share_count while retaining 0 and integer counts', async () => {
    const sql = createMockSql((q) => {
      if (/WITH kw_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords tk/i.test(q)) {
        return [{
          id: 231, keyword: 'linen dress', category: 'fashion', interest_id: '9123456',
          search_volume: 12000, seo_breadcrumbs: ['Fashion'], taxonomy_checked_at: '2026-12-01T00:00:00Z',
          pit_mapped: true, is_active: true, last_crawled_at: '2026-12-10T00:00:00Z',
          target_pin_count: 25, metadata: {}
        }];
      }
      if (/FROM keyword_serp_positions/i.test(q) && /ws_pin_anchors/i.test(q)) {
        return [
          { pin_id: '231100000001', title: 'Null Counts', rank_position: 1, save_count: null, repin_count: null, comment_count: null, share_count: null, daily_save_velocity: null, crawled_at: '2026-12-10T00:00:00Z', metadata: {} },
          { pin_id: '231100000002', title: 'Zero Counts', rank_position: 2, save_count: 0, repin_count: 0, comment_count: 0, share_count: 0, daily_save_velocity: 0, crawled_at: '2026-12-10T00:00:00Z', metadata: {} },
          { pin_id: '231100000003', title: 'String Counts', rank_position: 3, save_count: 200, repin_count: 40, comment_count: '19', share_count: '7.9', daily_save_velocity: 12, crawled_at: '2026-12-10T00:00:00Z', metadata: {} },
          { pin_id: '231100000004', title: 'Empty Counts', rank_position: 4, save_count: 50, repin_count: 5, comment_count: undefined, share_count: '', daily_save_velocity: 2, crawled_at: '2026-12-10T00:00:00Z', metadata: {} }
        ];
      }
      if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 0 }];
      return [];
    });

    const out = await getKeywordSERPComparison(sql, 231, { workspaceId: 2, forceRefresh: true });
    assert.equal(out.status, 'active');
    const byId = new Map(out.current_pins.map((p) => [p.pin_id, p]));
    assert.deepEqual([byId.get('231100000001').comment_count, byId.get('231100000001').share_count], [null, null]);
    assert.deepEqual([byId.get('231100000002').comment_count, byId.get('231100000002').share_count], [0, 0]);
    assert.deepEqual([byId.get('231100000003').comment_count, byId.get('231100000003').share_count], [19, 7]);
    assert.deepEqual([byId.get('231100000004').comment_count, byId.get('231100000004').share_count], [null, null]);
  });
});

describe('231.5 P2 #2 Symmetric Personal-Creator Gate & P2 #7 SSOT Constants + Watchlist 365', () => {
  it('aligns folders-crossover-enrichment Query 1 with folders-crossover-sql creatorIsPersonalSql (incl. GL trends_cache)', async () => {
    const enrSql = createMockSql(() => []);
    await fetchCreatorEnrichment(enrSql, { creatorHandles: ['maker_a'], effectiveFolderId: 42, effectiveWorkspaceId: 2 });
    const q1 = enrSql.calls.find((c) => /FROM competitor_profiles cp/i.test(c.sql)).sql;

    const auxSql = createMockSql(() => [{ pin_graph_seeds_count: 0, promoted_ads_count: 0, pinned_domain_count: 0, creator_count: 1 }]);
    await queryFolderOverviewAuxCounts(auxSql, 42, 2);
    const qAux = auxSql.calls[0].sql;

    for (const [label, q] of [['enrichment Q1', q1], ['overview aux', qAux]]) {
      assert.match(q, /NOT COALESCE\(\(\(cp\.profile_status = 'personal'\) IS TRUE/i, `${label} must apply creatorIsPersonalSql`);
      assert.match(q, /trends_cache tc_np[\s\S]*tc_np\.cache_kind = 'creator_non_business'[\s\S]*tc_np\.country = 'GL'/i, `${label} must check live GL trends_cache non-business flag`);
    }
  });

  it('uses hydration-sql SSOT constants in crossover helpers & pulse 3d lateral and aligns watchlist-helpers to 365 days', () => {
    const safeNum = (v, fb = null) => (v == null || v === '' ? fb : Number(v));
    assert.deepEqual(
      extractAuthenticRowGains({ save_count: PINTEREST_METRIC_CEILING, delta_saves_24h: 500, gains_3d: 900, gains_7d: 1200 }, safeNum),
      { gains_24h: 0, gains_3d: 0, gains_7d: 0 }
    );
    assert.deepEqual(
      extractAuthenticRowGains({ save_count: PINTEREST_METRIC_CEILING - 1, delta_saves_24h: 500, gains_3d: 900, gains_7d: 1200 }, safeNum),
      { gains_24h: 500, gains_3d: 900, gains_7d: 1200 }
    );

    const pulseFrag = buildPulse3dGainsLateralFrag().strings.join('');
    assert.match(pulseFrag, new RegExp(`LEAST\\(${DAILY_VELOCITY_CAP * ROLLING_GAINS_3D_MIN_SPAN_DAYS}::bigint`));
    assert.match(pulseFrag, new RegExp(`LEAST\\(${DAILY_VELOCITY_CAP}::double precision`));
    assert.match(pulseFrag, new RegExp(`>= ${PINTEREST_METRIC_CEILING}`));
    assert.match(pulseFrag, new RegExp(`dt\\.d_today - ${ROLLING_GAINS_3D_MIN_SPAN_DAYS}`));
    assert.match(pulseFrag, new RegExp(`dt\\.d_today - ${MAX_24H_VELOCITY_STALENESS_DAYS}`));
    assert.match(pulseFrag, /\(lu\.anchor_date\)::date IS NULL/i, 'Pulse 3d lateral must delegate Day-1 block to buildDay1AnchorBlockedSql');
    assert.match(pulseFrag, /s3\.cur_date <= s3\.prev_date/i, 'Pulse Breakout Radar 3d preserves cur_date > prev_date breakout semantics');

    const nowMs = Date.parse('2026-12-10T00:00:00Z');
    const daysAgoIso = (d) => new Date(nowMs - (d * 86_400_000)).toISOString();
    assert.equal(computeCreatorActivityMeta(daysAgoIso(364), { nowMs }).label, '12mo ago');
    assert.equal(computeCreatorActivityMeta(daysAgoIso(365), { nowMs }).label, '1y ago');
    assert.equal(computeCreatorActivityMeta(daysAgoIso(730), { nowMs }).label, '2y ago');
    assert.equal(computeCreatorActivityMeta(daysAgoIso(3650), { nowMs }).label, '10y ago');
  });
});
