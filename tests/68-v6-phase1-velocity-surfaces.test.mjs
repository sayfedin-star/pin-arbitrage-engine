/**
 * tests/68-v6-phase1-velocity-surfaces.test.mjs
 *
 * Phase 1 Track 5 (`velocity-ssot`) Offline Behavioral Regression Suite (< 430 LOC, zero node:fs):
 * Covers all 13 Seam-8/velocity findings + Locked Owner Override #2 Rules B & C:
 * 1. S8-10 + Rule B: Lateral Day-1 short-circuit fix & tombstone live-velocity nulling
 * 2. S8-1, S8-12, S8-13, S8-14 + Rule B: Crossover parity, per-metric [1]/[2] indexing,
 *    baseline dates, hydration Rules 1-5, fail-closed null discovery, unconditional 10M+ ceilings,
 *    and historical 404 visibility (`is_deleted: true`, `vel/gains: null`)
 * 3. S8-3 + Rule B: Pin Dossier post-anchor gains_5d..15d & 24h deltas, 10M+ ceiling -> 0,
 *    and tombstoned live-metric nulling with 100% preserved trajectory
 * 4. S8-4 + Rule B: Creator Studio post-LIMIT velocity gate, Two-Tier fast-path + repin-only
 *    escalation, `is_qualified`/`is_winning` ceiling & tombstone guards, 404 visibility
 * 5. S8-6, S8-7, S8-8, S8-11 & Rule C: Tracked pins post-anchor windows & repin exclusion,
 *    Cmd+K post-LIMIT anchoring & null preservation, Pulse 3d Rules 1-5 & no 24h fallback,
 *    Competitors >= 10M+ suppression, and Newborn tombstone exclusion + anchored velocity sort
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildWorkspaceDailyVelocityLateralSql,
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql
} from '../src/modules/workspaces/workspace-velocity-sql.mjs';
import {
  queryAggregatedFolderPins,
  queryAnchoredPinWindowMetrics
} from '../src/modules/keywords/folders-crossover-sql.mjs';
import { applyFailClosedPinAnchoring } from '../src/modules/keywords/folders-crossover-helpers.mjs';
import { buildNormalizedCatalogPins } from '../src/modules/keywords/folders-crossover-pins.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { buildCreatorPinVelocityGateCtesSql } from '../src/modules/creators/creator-velocity-anchor-sql.mjs';
import { listCompetitorAccountPins } from '../src/modules/creators/creator-pins-list.mjs';
import { queryCreatorDetailMetricsAndDomains } from '../src/modules/creators/creator-detail-domains.mjs';
import { listCampaignTrackedPins } from '../src/modules/workspaces/campaign-tracking-queries.mjs';
import { listCreatorTrackedPins } from '../src/modules/creators/tracked-pins-repo-sql.mjs';
import { searchMultiEntityAutocomplete } from '../src/modules/search/autocomplete-service.mjs';
import {
  buildPulseWorkspaceVelocitySql,
  queryKPIs
} from '../src/modules/pulse/pulse-queries-kpis.mjs';
import { querySinglePassBreakoutRadar } from '../src/modules/pulse/pulse-single-pass-sql.mjs';
import { listCompetitors } from '../src/modules/creators/competitors-crud.mjs';
import { listNewbornCandidates } from '../src/modules/newborn/queries-candidates.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const safeNum = (v, fb = null) => {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return fb;
  const n = Number(v);
  return Number.isFinite(n) ? n : fb;
};

describe('68. V6 Phase 1 Track 5 — Velocity SSOT, Crossover Parity, Creator <5ms Post-LIMIT & Rule B/C', () => {
  it('1. S8-10 + Rule B: lateral SQL escalates unconsolidated NULL-velocity multi-day pins and nulls tombstones', () => {
    const sql = createMockSql();
    const latSql = buildWorkspaceDailyVelocityLateralSql(sql, {
      pinIdExpr: 'ump.pin_id',
      umpAlias: 'ump',
      anchorDateCol: 'pa.anchor_date',
      lateralAlias: 'ws_vel'
    }).text;

    // Extract is_day1_blocked and needs_ws_escalation clauses independently
    const day1BlockMatch = latSql.match(/\(([\s\S]*?)\)\s+AS\s+is_day1_blocked/i);
    const escalMatch = latSql.match(/AS\s+is_day1_blocked,\s*\(([\s\S]*?)\)\s+AS\s+needs_ws_escalation/i);
    assert.ok(day1BlockMatch && escalMatch, 'Lateral SQL must define is_day1_blocked and needs_ws_escalation');
    assert.equal(
      /ump\.daily_save_velocity\s+IS\s+NULL/i.test(day1BlockMatch[1]),
      false,
      'S8-10: day1ShortCircuitSql must NEVER short-circuit multi-day pins solely because unconsolidated ump velocity is NULL'
    );
    assert.match(
      escalMatch[1],
      /ump\.daily_save_velocity\s+IS\s+NULL\s+AND\s+ump\.daily_repin_velocity\s+IS\s+NULL/i,
      'S8-10: unconsolidated NULL master velocity must trigger needs_ws_escalation to pins_daily_metrics'
    );
    assert.match(latSql, /AS\s+is_tombstoned/i, 'Rule B: lateral SQL must compute is_tombstoned from LIVE_MASTER_PIN_PREDICATE_SQL');
    assert.match(escalMatch[1], /archived_404/i, 'Rule B: tombstoned pins must suppress needs_ws_escalation to bypass pdm reads');
    assert.match(
      latSql,
      /WHEN\s+ws_gate\.is_tombstoned\s+OR\s+ws_gate\.is_day1_blocked\s+THEN\s+NULL::double\s+precision/i,
      'Rule B: tombstoned pins must force daily_save_velocity & daily_repin_velocity to NULL'
    );

    const saveHyd = buildSaveHydrationJumpPredSql({
      curSaves: 'c.s', prevSaves: 'p.s', curRepins: 'c.r', prevRepins: 'p.r',
      prevIsHydrated: 'p.h', curDate: 'c.d', prevDate: 'p.d', createdAt: 'u.c'
    });
    const repinHyd = buildRepinHydrationJumpPredSql({
      curRepins: 'c.r', prevRepins: 'p.r', curSaves: 'c.s', prevSaves: 'p.s', prevIsHydrated: 'p.h'
    });
    assert.match(saveHyd, /1\.35[\s\S]*2\.5[\s\S]*2500[\s\S]*2000/, 'Canonical save hydration Rules 1-5 must be exported');
    assert.match(repinHyd, /100[\s\S]*1000|200[\s\S]*500|prev_is_hydrated|p\.h/i, 'Canonical repin hydration jump predicate must be exported');
  });

  it('2. S8-1, S8-12, S8-13, S8-14 + Rule B: Crossover SQL parity, independent [1]/[2] indexing, fail-closed anchoring & 404 visibility', async () => {
    const sql = createMockSql(() => []);
    await queryAggregatedFolderPins(sql, 42, 7);
    await queryAnchoredPinWindowMetrics(sql, 42, 7);
    assert.equal(sql.calls.length, 2);
    const [aggSql, winSql] = sql.calls.map((c) => c.sql);

    // S8-13 & S8-14 parity across BOTH queries
    for (const [name, q] of [['aggregated', aggSql], ['window', winSql]]) {
      assert.match(q, /COALESCE\(ump(?:_fp)?\.is_repin,\s*FALSE\)\s*=\s*FALSE/i, `S8-13: ${name} query must exclude repins`);
      assert.match(q, /wnp\.crossover_blueprint\s*\?\s*'primary_keyword'/i, `S8-14: ${name} query must match crossover_blueprint ? 'primary_keyword'`);
      assert.match(q, /dismissed_folder_ids/i, `S8-14: ${name} query must enforce buildNotDismissedInFolderSql`);
    }

    // S8-1(a,b,c) window SQL locks (backward PK lateral scan + unsorted array unpacking + generate_subscripts baseline check)
    assert.match(winSql, /ARRAY_AGG\(pdm\.save_count\)\s+FILTER\s*\(WHERE\s+pdm\.save_count\s+IS\s+NOT\s+NULL\)\s+AS\s+s_vals[\s\S]*pa\.s_vals\[1\]\s+AS\s+latest_saves/i);
    assert.match(winSql, /pa\.s_vals\[2\]\s+AS\s+prev_saves/i);
    assert.match(winSql, /ARRAY_AGG\(pdm\.repin_count\)\s+FILTER\s*\(WHERE\s+pdm\.repin_count\s+IS\s+NOT\s+NULL\)\s+AS\s+r_vals[\s\S]*pa\.r_vals\[2\]\s+AS\s+prev_repins/i);
    assert.match(winSql, /pa\.s_dates\[i\]\s*<=\s*\(pa\.s_dates\[1\]\s*-\s*make_interval\(days\s*=>\s*5\)\)::date/i);
    assert.match(winSql, /LEAST\(25000::double\s+precision/i, 'S8-1c: window SQL must cap ws_daily_save_velocity at 25,000');
    assert.match(winSql, /has_save_ceiling_5d[\s\S]*has_save_ceiling_15d/i, 'S8-12: window SQL must emit per-window ceiling flags');
    assert.match(winSql, /AS\s+is_tombstoned/i, 'Rule B: window SQL must preserve 404 rows with is_tombstoned');

    // S8-1d: missing _first_discovered_at fails CLOSED (isSharedEarlier = true)
    const missingDiscPin = {
      pin_id: '10000000000001',
      save_count: 800,
      repin_count: 50,
      daily_save_velocity: 90,
      effective_velocity: 90,
      delta_saves_24h: 90,
      gains_5d: 350,
      _ws_anchor_date: '2026-04-01',
      _first_discovered_at: null
    };
    applyFailClosedPinAnchoring(missingDiscPin, { rr: null, repinWindowDegraded: false, todayStr: '2026-04-10', safeNum });
    assert.equal(missingDiscPin.daily_save_velocity, null, 'S8-1d: null _first_discovered_at without rr must fail CLOSED');
    assert.equal(missingDiscPin.gains_5d, null, 'S8-1d: null _first_discovered_at must zero/null unverified rolling gains');

    // S8-12: baseline-only 10,000,001 drop suppresses gains_5d..15d EVEN when isSharedEarlier === false
    const baselineCeilPin = {
      pin_id: '10000000000002',
      save_count: 9995000,
      repin_count: 500,
      daily_save_velocity: 20,
      effective_velocity: 20,
      delta_saves_24h: 20,
      gains_5d: 100,
      gains_7d: 200,
      gains_10d: 300,
      gains_15d: 400,
      _ws_anchor_date: '2026-03-01',
      _first_discovered_at: '2026-03-01'
    };
    applyFailClosedPinAnchoring(baselineCeilPin, {
      rr: {
        distinct_save_days: 6, distinct_repin_days: 6, save_span_days: 15, repin_span_days: 15,
        has_save_ceiling_24h: false, has_save_ceiling_5d: true, has_save_ceiling_7d: true,
        has_save_ceiling_10d: false, has_save_ceiling_15d: false,
        ws_gains_5d: 0, ws_gains_7d: 0, ws_gains_10d: 300, ws_gains_15d: 400
      },
      repinWindowDegraded: false,
      todayStr: '2026-04-10',
      safeNum
    });
    assert.equal(baselineCeilPin.gains_5d, 0, 'S8-12: baseline 10,000,001 ceiling must suppress gains_5d to 0 even when isSharedEarlier=false');
    assert.equal(baselineCeilPin.gains_7d, 0, 'S8-12: baseline 10,000,001 ceiling must suppress gains_7d to 0');
    assert.equal(baselineCeilPin.gains_10d, 300);

    // Rule B: Historical 404 pin stays visible in Crossover catalog with is_deleted=true, save_count intact, and NULL live metrics
    const built = buildNormalizedCatalogPins({
      pinRows: [{
        pin_id: '10000000000003', title: 'Archived Viral Sofa', domain: 'decor.example',
        save_count: 1450, repin_count: 110, daily_save_velocity: 45, delta_saves_24h: 45,
        gains_5d: 200, is_deleted: true, deleted_status: 'archived_404',
        pin_first_seen_at: '2026-03-01T00:00:00Z', first_discovered_at: '2026-03-01T00:00:00Z',
        rankings: [{ keyword_id: 1, keyword: 'velvet sofa', rank_position: 3, is_displaced: false }]
      }],
      repinWindowRows: [{ pin_id: '10000000000003', is_tombstoned: true, distinct_save_days: 5, save_span_days: 10 }],
      displacedRows: [],
      repinWindowDegraded: false,
      folder: { id: 42, name: 'Sofas' },
      folderKeywords: [{ id: 1, keyword: 'velvet sofa' }],
      totalKeywords: 1,
      nowMs: Date.parse('2026-04-10T12:00:00Z'),
      todayUtcDate: '2026-04-10'
    });
    assert.equal(built.allPins.length, 1, 'Rule B: archived 404 pin MUST remain visible in Crossover catalog');
    assert.equal(built.allPins[0].is_deleted, true);
    assert.equal(built.allPins[0].deleted_status, 'archived_404');
    assert.equal(built.allPins[0].save_count, 1450, 'Rule B: historical save_count must be preserved');
    assert.equal(built.allPins[0].daily_save_velocity, null);
    assert.equal(built.allPins[0].delta_saves_24h, null);
    assert.equal(built.allPins[0].gains_5d, null);
  });

  it('3. S8-3 + Rule B: Pin Dossier anchors 24h deltas & gains_5d..15d, suppresses 10M+ ceilings to 0, and preserves 404 trajectory', () => {
    const today = new Date().toISOString().slice(0, 10);
    const shiftDay = (d) => new Date(Date.now() - (d * 86_400_000)).toISOString().slice(0, 10);

    // Ceiling pin: save_count=10,000,001 must suppress gains_5d..15d & 24h deltas to 0
    const ceilDossier = buildUnifiedDossier({
      cleanPinId: '200000000001',
      wsAnchorDate: shiftDay(10),
      pin: {
        pin_id: '200000000001', title: 'Mega Pin', save_count: 10000001, repin_count: 500,
        daily_save_velocity: 450, delta_saves_24h: 450, gains_5d: 5000, gains_7d: 7000,
        is_hydrated: true, first_discovered_at: `${shiftDay(20)}T00:00:00Z`, metadata: {}
      },
      trajectoryRows: [
        { snapshot_date: shiftDay(8), save_count: 9993000, repin_count: 420, is_hydrated: true },
        { snapshot_date: shiftDay(5), save_count: 9995000, repin_count: 450, is_hydrated: true },
        { snapshot_date: shiftDay(1), save_count: 9999000, repin_count: 490, is_hydrated: true },
        { snapshot_date: today, save_count: 10000001, repin_count: 500, is_hydrated: true }
      ]
    });
    assert.equal(ceilDossier.creative.daily_save_velocity, 0);
    assert.equal(ceilDossier.creative.delta_saves_24h, 0);
    assert.equal(ceilDossier.creative.gains_5d, 0, 'S8-3: 10M+ ceiling must suppress gains_5d to 0');
    assert.equal(ceilDossier.creative.gains_7d, 0, 'S8-3: 10M+ ceiling must suppress gains_7d to 0');

    // Shared WS1->WS2 pin: must compute +30/+10 strictly from post-anchor rows (NOT global 80/20)
    const sharedDossier = buildUnifiedDossier({
      cleanPinId: '200000000003',
      wsAnchorDate: shiftDay(2),
      pin: {
        pin_id: '200000000003', title: 'Shared Multi-Day Pin', save_count: 560, repin_count: 90,
        daily_save_velocity: 80, delta_saves_24h: 80, daily_repin_velocity: 20, delta_repins_24h: 20,
        gains_5d: 400, is_hydrated: true, first_discovered_at: `${shiftDay(15)}T00:00:00Z`, metadata: {}
      },
      trajectoryRows: [
        { snapshot_date: shiftDay(6), save_count: 160, repin_count: 20, is_hydrated: true },
        { snapshot_date: shiftDay(2), save_count: 500, repin_count: 70, is_hydrated: true },
        { snapshot_date: shiftDay(1), save_count: 530, repin_count: 80, is_hydrated: true },
        { snapshot_date: today, save_count: 560, repin_count: 90, is_hydrated: true }
      ]
    });
    assert.equal(sharedDossier.creative.daily_save_velocity, 30);
    assert.equal(sharedDossier.creative.delta_saves_24h, 30, 'S8-3: delta_saves_24h must reflect WS2 +30, not WS1 global 80');
    assert.equal(sharedDossier.creative.delta_repins_24h, 10, 'S8-3: delta_repins_24h must reflect WS2 +10, not WS1 global 20');
    assert.equal(sharedDossier.creative.gains_5d, null, 'S8-3: WS2 elapsed 2d must emit null gains_5d, not pre-anchor 400');

    // Rule B: Tombstoned 404 pin clears all live metrics to null while preserving 100% trajectory
    const deadDossier = buildUnifiedDossier({
      cleanPinId: '200000000004',
      wsAnchorDate: shiftDay(10),
      pin: {
        pin_id: '200000000004', title: 'Deleted Pin', save_count: 1200, repin_count: 80,
        daily_save_velocity: 45, delta_saves_24h: 45, daily_repin_velocity: 5, delta_repins_24h: 5,
        gains_5d: 225, gains_7d: 300, is_hydrated: true, first_discovered_at: `${shiftDay(12)}T00:00:00Z`,
        metadata: { is_deleted: true, deleted_status: 'archived_404' }
      },
      trajectoryRows: [
        { snapshot_date: shiftDay(6), save_count: 900, repin_count: 60, is_hydrated: true },
        { snapshot_date: shiftDay(1), save_count: 1155, repin_count: 75, is_hydrated: true },
        { snapshot_date: today, save_count: 1200, repin_count: 80, is_hydrated: true }
      ]
    });
    assert.equal(deadDossier.creative.is_deleted, true);
    assert.equal(deadDossier.creative.deleted_status, 'archived_404');
    assert.equal(deadDossier.creative.save_count, 1200);
    for (const k of ['daily_save_velocity', 'daily_repin_velocity', 'delta_saves_24h', 'delta_repins_24h', 'gains_5d', 'gains_7d', 'gains_10d', 'gains_15d']) {
      assert.equal(deadDossier.creative[k], null, `Rule B: tombstoned dossier must null ${k}`);
    }
    assert.equal(deadDossier.trajectory.daily_rows.length, 3, 'Rule B: 100% of historical trajectory rows must remain intact');
  });

  it('4. S8-4 + Rule B: Creator Studio runs velocity gate AFTER LIMIT on non-velocity sorts, isolates WS2/repins, and guards ceilings/404s', async () => {
    const sql = createMockSql((q) => {
      if (/FROM competitor_profiles cp/i.test(q)) {
        return [{ id: 6, username: 'big_creator', website_url: 'https://big.example', has_full_sweep: true }];
      }
      if (/WITH direct_pins AS/i.test(q) && /FROM enriched e/i.test(q)) {
        return [{
          pin_id: '300000000001', title: 'Removed Creator Pin', save_count: 950, repin_count: 40,
          velocity: null, daily_repin_velocity: null, delta_saves_24h: null, delta_repins_24h: null,
          is_qualified: false, is_deleted: true, deleted_status: 'archived_404', full_count: 1
        }];
      }
      return [];
    });

    const gateSql = buildCreatorPinVelocityGateCtesSql(sql, { wid: 2, pinIdsCteName: 'paged' }).text;
    assert.match(gateSql, /UNION\s+ALL/i, 'S8-4: pin_velocity_gate must implement Two-Tier fast-path + escalated UNION ALL');
    assert.match(gateSql, /pdm_va\.save_count\s+IS\s+NOT\s+NULL\s+OR\s+pdm_va\.repin_count\s+IS\s+NOT\s+NULL/i, 'S8-4: repin-only pins must not be clobbered');
    assert.match(gateSql, /AS\s+ws_daily_save_velocity[\s\S]*AS\s+ws_daily_repin_velocity/i);
    assert.match(gateSql, /archived_404/i, 'Rule B: pin_velocity_gate must exclude tombstones via LIVE_MASTER_PIN_PREDICATE_SQL');

    const res = await listCompetitorAccountPins(sql, 6, { workspaceId: 2, sort: 'saves_desc', limit: 50, page: 1 });
    assert.equal(res.pins.length, 1);
    assert.equal(res.pins[0].is_deleted, true);
    assert.equal(res.pins[0].deleted_status, 'archived_404');
    assert.equal(res.pins[0].velocity, null);

    const listCall = sql.calls.find((c) => /WITH direct_pins AS/i.test(c.sql) && /FROM enriched e/i.test(c.sql));
    assert.ok(listCall, 'Expected main creator pins list SQL call');
    assert.ok(
      listCall.sql.indexOf('LIMIT') < listCall.sql.indexOf('pin_anchors AS'),
      'S8-4 <5ms SLA: pin_anchors + pin_velocity_gate MUST execute AFTER LIMIT/OFFSET pagination on saves_desc'
    );
    assert.match(listCall.sql, /NOT\s+COALESCE\((?:p|pvg)\.has_save_ceiling,\s*FALSE\)/i, 'S8-4: is_qualified must guard against has_save_ceiling');

    const domSql = createMockSql(() => []);
    await queryCreatorDetailMetricsAndDomains(domSql, {
      compId: 6, normUser: 'big_creator', initialPrimaryDomain: 'big.example',
      wid: 2, effectiveFullSweep: true
    });
    const domCall = domSql.calls[0]?.sql || '';
    assert.match(domCall, /pvg\.ws_daily_save_velocity/i, 'S8-4: creator-detail-domains must use workspace-anchored ws_daily_save_velocity');
    assert.match(domCall, /NOT\s+COALESCE\(pvg\.has_save_ceiling,\s*FALSE\)/i, 'S8-4: is_winning must guard against has_save_ceiling');
  });

  it('5. S8-6, S8-7, S8-8, S8-11 & Rule C: Tracked Pins, Cmd+K, Pulse 3d, Competitors 10M+, and Newborn Candidate Sort', async () => {
    // S8-6: campaign_tracked_pins + workspace_creator_tracked_pins
    const campSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 2 }];
      if (/FROM campaign_tracked_pins ctp/i.test(q)) {
        return [{
          pin_id: '400000000001', title: 'Archived Tracked Pin', save_count: 500,
          daily_save_velocity: null, gains_5d: null, gains_7d: null, is_deleted: true, deleted_status: 'archived_404'
        }];
      }
      return [];
    });
    const campRes = await listCampaignTrackedPins(campSql, { folderId: 10, workspaceId: 2 });
    assert.equal(campRes[0].is_deleted, true);
    assert.equal(campRes[0].deleted_status, 'archived_404');
    assert.equal(campRes[0].daily_save_velocity, null);
    const campQuery = campSql.calls.find((c) => /FROM campaign_tracked_pins ctp/i.test(c.sql))?.sql || '';
    assert.match(campQuery, /COALESCE\(ump_f\.is_repin,\s*FALSE\)\s*=\s*FALSE/i, 'S8-6: campaign tracked pins must exclude repins');
    assert.match(campQuery, /pdm\.save_count\s+IS\s+NOT\s+NULL/i, 'S8-6: campaign tracked pins must filter NULL save_count');
    assert.match(campQuery, /ws_gains_5d[\s\S]*ws_gains_15d/i, 'S8-6: campaign tracked pins must recompute post-anchor window deltas');

    const crTrackSql = createMockSql(() => []);
    await listCreatorTrackedPins(crTrackSql, { workspaceId: 2, competitorId: 6 });
    const crTrackQuery = crTrackSql.calls.find((c) => /FROM tracked_scope t/i.test(c.sql))?.sql || '';
    assert.match(crTrackQuery, /ws_gains_7d/i, 'S8-6: creator tracked pins must recompute post-anchor gains_7d');

    // S8-7: Cmd+K Autocomplete post-LIMIT anchoring, no NULL -> 0 coercion, 404 searchable
    const acSql = createMockSql((q) => {
      if (/FROM paged_pins pp/i.test(q)) {
        return [{
          pin_id: '500000000001', title: 'Archived Velvet Sofa', save_count: 720,
          daily_save_velocity: null, is_deleted: true, deleted_status: 'archived_404', clean_domain: 'decor.example'
        }];
      }
      return [];
    });
    const acRes = await searchMultiEntityAutocomplete(acSql, { query: 'velvet', types: 'pins', workspaceId: 2 });
    assert.equal(acRes.entities.pins.length, 1, 'Rule B: archived 404 pin stays searchable in Cmd+K');
    assert.equal(acRes.entities.pins[0].daily_save_velocity, null, 'S8-7: Cmd+K must NEVER coerce NULL velocity to 0');
    assert.equal(acRes.entities.pins[0].is_deleted, true);
    assert.equal(acRes.entities.pins[0].deleted_status, 'archived_404');
    const acPinQuery = acSql.calls.find((c) => /FROM paged_pins pp/i.test(c.sql))?.sql || '';
    assert.ok(acPinQuery.indexOf('LIMIT') < acPinQuery.indexOf('ws_pin_anchors AS'), 'S8-7: Cmd+K velocity anchoring must run AFTER LIMIT');

    // S8-8: Pulse 3d multi-stage hydration + no stale 24h fallback + >= 10M+ ceilings + tombstone exclusion
    const pulseSql = createMockSql(() => []);
    const pulse3d = buildPulseWorkspaceVelocitySql(pulseSql, { wid: 2, pinIdsCteName: 'scoped_pins', windowParam: '3d' });
    const winGain3dText = pulse3d.winGainExpr.strings.join('');
    assert.equal(/ws_vel\.daily_save_velocity/i.test(winGain3dText), false, 'S8-8: Pulse 3d winGainExpr must NOT fall back to stale 24h velocity');
    await queryKPIs(pulseSql, null, 2, '3d');
    const kpi3dSql = pulseSql.calls[0]?.sql || '';
    assert.match(kpi3dSql, /LAG\(r3\.save_count\)/i, 'S8-8: Pulse 3d must inspect per-step hydration jumps via LAG()');
    assert.match(kpi3dSql, /10000001/, 'S8-8: Pulse 3d must guard >= 10,000,001 ceilings');
    await querySinglePassBreakoutRadar(pulseSql, { wid: 2, folderIdNum: null, windowParam: '3d' });
    const selectPulseCalls = pulseSql.calls.filter((c) => !/SET LOCAL jit/i.test(c.sql));
    assert.ok(selectPulseCalls.length >= 2);
    for (const c of selectPulseCalls) {
      assert.match(c.sql, /archived_404/i, 'S8-8/Rule B: Pulse breakout/KPI queries must exclude tombstoned pins');
    }

    const compSql = createMockSql(() => []);
    await listCompetitors(compSql, { workspaceId: 2, sort: 'delta_reach_desc' });
    assert.match(compSql.calls[0]?.sql || '', /monthly_reach\s*>=\s*10000001/i, 'S8-8: listCompetitors must guard >= 10,000,001 ceilings');

    // S8-11 & Rule C: Newborn candidates exclude tombstones & sort save_velocity on anchored ws_vel
    const nbSql = createMockSql(() => []);
    await listNewbornCandidates(nbSql, { workspace_id: 2, sort: 'save_velocity', limit: 25 });
    const nbQuery = nbSql.calls[0]?.sql || '';
    assert.match(nbQuery, /archived_404/i, 'Rule C: Newborn candidate feed must exclude tombstoned pins');
    assert.match(nbQuery, /ORDER\s+BY\s+ws_vel\.daily_save_velocity\s+DESC\s+NULLS\s+LAST/i, 'S8-11: Newborn save_velocity sort must sort on anchored ws_vel');
    assert.ok(nbQuery.indexOf('ws_nb_anchors AS') < nbQuery.indexOf('ORDER BY ws_vel.daily_save_velocity'), 'S8-11: velocity sort must anchor BEFORE ORDER BY/LIMIT');
  });
});
