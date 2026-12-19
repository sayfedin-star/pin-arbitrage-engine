/**
 * tests/110-v6-wave2-track-a-hydration-velocity.test.mjs
 *
 * Wave 2 Track A Offline Behavioral Regression Suite (<= 490 NL, zero node:fs, zero public IPv4):
 * 1. Shared L1 `hydration-sql.mjs` read/write parity (`allowNullPrev`, `prev_s.is_hydrated`, `is_zero_save_drop_anomaly`)
 * 2. `evaluateLivePinMetricAcceptance` SSOT + Pidgets `{ preserveCeiling: true, cap: 0 }`
 * 3. `evaluateLivePinMetricAcceptance` across all 4 callers (SERP, boards-pins-hydrate, related-pin-tracker, keyword-velocity-inspect)
 * 4. `creator-velocity-pin-hydrate.mjs` R2-S1-P1-05 non-resurrection & collapsed PinResource save stripping
 * 5. `hydratePinZeroCookie` P0-4 child-vs-root metric isolation + `root_save_count`/`root_repin_count` + `root_pin`
 * 6. `math-trajectory.mjs:203` intraday `priorCalOpts` + `F-18` `dossier-provenance-queries.mjs` `10M/10M+1 -> NULL`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DAILY_VELOCITY_CAP,
  PINTEREST_CEILING_VALUE,
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql
} from '../src/lib/hydration-sql.mjs';
import { evaluateLivePinMetricAcceptance } from '../src/lib/math-hydration.mjs';
import { sanitizeDossierTrajectory } from '../src/lib/math-trajectory.mjs';
import { parsePidgetsPinRecord } from '../src/core/pinterest/pin-pidgets-parser.mjs';
import {
  buildWorkspaceDailyVelocityLateralSql,
  buildSaveHydrationJumpPredSql as lateralSavePred,
  buildRepinHydrationJumpPredSql as lateralRepinPred
} from '../src/modules/workspaces/workspace-velocity-lateral-sql.mjs';
import {
  buildSaveHydrationJumpPredSql as wsSavePred,
  buildRepinHydrationJumpPredSql as wsRepinPred
} from '../src/modules/workspaces/workspace-velocity-sql.mjs';
import {
  buildPinIngestVelocityCtesSql,
  buildUpsertDailyMetricsCteSql
} from '../src/modules/pins/repository-daily-metrics.mjs';
import {
  buildPreparedSerpPins,
  enrichSerpPinsWithPidgetsAndHybrid
} from '../src/modules/keywords/serp-crawler-enrich.mjs';
import { hydrateAndPersistBoardPins } from '../src/modules/creators/boards-pins-hydrate.mjs';
import { trackRelatedPinCandidatesBatch } from '../src/modules/pins/related-pin-tracker.mjs';
import { inspectPinsConcurrently } from '../scripts/lib/keyword-velocity-inspect.mjs';
import { hydrateCreatorCatalogPinSource } from '../scripts/lib/creator-velocity-pin-hydrate.mjs';
import {
  pretriageCandidatesWithPidgets,
  hydratePinZeroCookie
} from '../src/modules/newborn/surface-hydrators.mjs';
import { loadPinCreatorProfileRow } from '../src/modules/pins/dossier-provenance-queries.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

describe('110. V6 Wave 2 Track A — Unified Pin Hydration, Metric Integrity, Velocity Pipeline & F-18', () => {
  it('1. enforces L1 hydration-sql.mjs read/write parity, allowNullPrev, prev_s.is_hydrated, and cross-day zero-save guard', () => {
    assert.equal(DAILY_VELOCITY_CAP, 25000);
    assert.equal(PINTEREST_CEILING_VALUE, 10000001);
    assert.equal(lateralSavePred, buildSaveHydrationJumpPredSql);
    assert.equal(lateralRepinPred, buildRepinHydrationJumpPredSql);
    assert.equal(wsSavePred, buildSaveHydrationJumpPredSql);
    assert.equal(wsRepinPred, buildRepinHydrationJumpPredSql);

    const readSavePred = buildSaveHydrationJumpPredSql({
      curSaves: 'c.s', prevSaves: 'p.s', curRepins: 'c.r', prevRepins: 'p.r',
      prevIsHydrated: 'p.h', curDate: 'c.d', prevDate: 'p.d', createdAt: 'u.c',
      allowNullPrev: true
    });
    assert.match(readSavePred, /p\.s IS NULL/);
    assert.match(readSavePred, /\(p\.s = 0 AND COALESCE\(p\.h, FALSE\) = TRUE AND c\.s > 0 AND NOT \(/);
    assert.match(readSavePred, /COALESCE\(\(c\.d\)::timestamp AT TIME ZONE 'UTC', NOW\(\)\) - u\.c/);
    assert.equal(/NOW\(\) - u\.c/.test(readSavePred), false, '14-day newborn window must anchor to curDate, not raw NOW()');

    const writeSavePred = buildSaveHydrationJumpPredSql({
      curSaves: 'c.s', prevSaves: 'p.s', curRepins: 'c.r', prevRepins: 'p.r',
      prevIsHydrated: 'p.h', curDate: 'c.d', prevDate: 'p.d', createdAt: 'u.c',
      allowNullPrev: false
    });
    assert.equal(/p\.s IS NULL/.test(writeSavePred), false, 'Write path must not flag NULL prevSaves as jump');
    assert.match(writeSavePred, /p\.s IS NOT NULL AND c\.s IS NOT NULL AND c\.s > p\.s/);

    const repin5Arg = buildRepinHydrationJumpPredSql({
      curRepins: 'c.r', prevRepins: 'p.r', curSaves: 'c.s', prevSaves: 'p.s', prevIsHydrated: 'p.h'
    });
    assert.match(repin5Arg, /1\.35[\s\S]*2\.5[\s\S]*2500[\s\S]*2000/, '5-arg fallback must still delegate all 5 save rules');
    assert.equal(/undefined|null/i.test(repin5Arg.replace(/IS NOT NULL|IS NULL|NULLIF/g, '')), false);

    const repinWritePred = buildRepinHydrationJumpPredSql({
      curRepins: 'c.r', prevRepins: 'p.r', curSaves: 'c.s', prevSaves: 'p.s',
      prevIsHydrated: 'p.h', curDate: 'c.d', prevDate: 'p.d', createdAt: 'u.c',
      allowNullPrev: false
    });
    assert.equal(/p\.r IS NULL/.test(repinWritePred), false);
    assert.match(repinWritePred, /p\.r IS NOT NULL AND c\.r IS NOT NULL AND c\.r > p\.r/);
    assert.match(repinWritePred, /COALESCE\(\(c\.d\)::timestamp AT TIME ZONE 'UTC', NOW\(\)\) - u\.c/);

    const sql = createMockSql();
    const latSql = buildWorkspaceDailyVelocityLateralSql(sql).text;
    assert.match(latSql, /ws_repin_lat\.cur_date[\s\S]*ws_repin_lat\.prev_date[\s\S]*ws_gate\.created_at_pinterest/);
    assert.match(latSql, /ump_save_count >= 10000001[\s\S]*cur_saves >= 10000001[\s\S]*prev_saves >= 10000001/);

    const ingestSql = buildPinIngestVelocityCtesSql(sql, []).text;
    const upsertDailySql = buildUpsertDailyMetricsCteSql(sql).text;
    assert.match(
      ingestSql,
      /CASE WHEN prev_raw\.save_count IS NOT NULL THEN prev_raw\.is_hydrated ELSE COALESCE\(prev_s\.is_hydrated, prev_raw\.is_hydrated\) END AS is_hydrated/
    );
    assert.match(
      ingestSql,
      /\(prev_raw\.save_count IS NULL AND prev_s\.recorded_date IS NOT NULL AND prev_s\.save_count = 0 AND COALESCE\(prev_s\.is_hydrated, FALSE\) = FALSE\)/
    );
    assert.match(
      ingestSql,
      /\(prev_r\.recorded_date IS NOT NULL AND COALESCE\(prev_r\.is_hydrated, FALSE\) = FALSE\)/
    );
    assert.match(
      ingestSql,
      /\(prev_r\.recorded_date IS NULL AND ump_prev\.pin_id IS NOT NULL AND \(ump_prev\.repin_count IS NULL OR COALESCE\(ump_prev\.is_hydrated, FALSE\) = FALSE\)\)/
    );
    assert.match(
      ingestSql,
      /\(rb\.save_count = 0 AND COALESCE\(prev_raw\.save_count, prev_s\.save_count, ump_prev\.save_count, 0\) >= 5\) AS is_zero_save_drop_anomaly/
    );
    assert.match(ingestSql, /eb\.is_zero_save_drop_anomaly = TRUE THEN NULL::bigint ELSE eb\.save_count END AS effective_save_count/);
    assert.match(ingestSql, /eb\.is_zero_save_drop_anomaly = TRUE THEN COALESCE\(eb\.prev_ump_is_hydrated, eb\.is_hydrated, FALSE\)/);
    assert.equal(
      (ingestSql.match(/eb\.is_confirmed_deleted = TRUE OR eb\.is_zero_save_drop_anomaly = TRUE OR eb\.was_live_scraped = FALSE/g) || []).length,
      4,
      'All 4 velocity/delta expressions (effective_save_velocity, effective_repin_velocity, true_delta_saves_24h, true_delta_repins_24h) must null on is_zero_save_drop_anomaly'
    );
    assert.match(ingestSql, /eb\.save_count >= 10000001 OR eb\.prev_save_count >= 10000001[\s\S]*eb\.safe_repin_count >= 10000001 OR eb\.prev_repin_count >= 10000001/);
    assert.match(upsertDailySql, /AND COALESCE\(cb\.is_zero_save_drop_anomaly, FALSE\) = FALSE/);
  });

  it('2. validates evaluateLivePinMetricAcceptance SSOT & Pidgets { preserveCeiling: true, cap: 0 } parsing', async () => {
    for (const bad of [
      null,
      { save_count: 100, is_missing: true },
      { save_count: 100, is_transient_error: true },
      { save_count: 100, is_deleted: true },
      { save_count: 100, confirmed_deleted: true }
    ]) {
      const r = evaluateLivePinMetricAcceptance(bad, { prevSaves: 300, prevRepins: 40 });
      assert.deepEqual(
        [r.acceptedSaves, r.acceptedRepins, r.saveCount, r.repinCount, r.wasLiveScraped],
        [false, false, 300, 40, false]
      );
    }

    const implicitZero = evaluateLivePinMetricAcceptance({ save_count: 0, repin_count: 0 });
    assert.deepEqual([implicitZero.acceptedSaves, implicitZero.acceptedRepins, implicitZero.wasLiveScraped], [false, false, false]);

    const explicitNewbornZero = evaluateLivePinMetricAcceptance({ save_count: 0, has_explicit_saves: true, repin_count: 0, has_explicit_repins: true });
    assert.deepEqual([explicitNewbornZero.acceptedSaves, explicitNewbornZero.acceptedRepins, explicitNewbornZero.saveCount, explicitNewbornZero.wasLiveScraped], [true, true, 0, true]);

    const collapsed = evaluateLivePinMetricAcceptance(
      { save_count: 350, has_explicit_saves: true, repin_count: 0, has_explicit_repins: true },
      { prevSaves: 500, prevRepins: 50 }
    );
    assert.deepEqual(
      [collapsed.savesCollapsed, collapsed.acceptedSaves, collapsed.saveCount, collapsed.repinsCollapsed, collapsed.acceptedRepins, collapsed.repinCount, collapsed.wasLiveScraped],
      [true, false, 500, true, false, 50, false]
    );

    const reqExplicit = evaluateLivePinMetricAcceptance(
      { save_count: 90, repin_count: 15 },
      { requireExplicitSavesForPositive: true }
    );
    assert.deepEqual([reqExplicit.acceptedSaves, reqExplicit.acceptedRepins], [false, false]);

    const parsedCeil = parsePidgetsPinRecord({
      id: '110000000010',
      aggregated_pin_data: { aggregated_stats: { saves: '10M+' } },
      repin_count: 12_500_000,
      comment_count: 10_000_000
    });
    assert.equal(parsedCeil.save_count, PINTEREST_CEILING_VALUE);
    assert.equal(parsedCeil.repin_count, 12_500_000, 'Pidgets parser must leave authentic >10M counts uncapped');
    assert.equal(parsedCeil.comment_count, PINTEREST_CEILING_VALUE);

    const mockRouter = {
      requestJson: async () => ({
        ok: true,
        status: 200,
        data: {
          data: [{
            id: '110000000011',
            title: 'Uncapped Viral Pin',
            aggregated_pin_data: { aggregated_stats: { saves: 14_200_000 } },
            repin_count: '10M+',
            pinner: { username: 'mega_pinner', follower_count: 10_000_000, pin_count: 120 }
          }]
        }
      })
    };
    const preMap = await pretriageCandidatesWithPidgets(['110000000011'], mockRouter, { concurrency: 1 });
    const preRec = preMap.get('110000000011');
    assert.equal(preRec.save_count, 14_200_000, 'surface-pidgets-pretriage must keep >10M saves uncapped');
    assert.equal(preRec.repin_count, PINTEREST_CEILING_VALUE, 'surface-pidgets-pretriage must preserve 10M+ ceiling sentinel');
  });

  it('3. enforces evaluateLivePinMetricAcceptance across SERP, boards-pins-hydrate, related-pin-tracker & keyword-velocity-inspect', async () => {
    // Caller 1: SERP buildPreparedSerpPins + enrichSerpPinsWithPidgetsAndHybrid + enrichSerpPinsDeepDna
    const prepared = buildPreparedSerpPins({
      rawResults: [
        { id: '110000000101', type: 'pin', title: 'Raw Zero Card', save_count: 0 },
        { id: '110000000102', type: 'pin', title: 'Explicit Agg Zero', aggregated_pin_data: { aggregated_stats: { saves: 0 } } },
        { id: '110000000103', type: 'pin', title: 'Existing Viral Pin', save_count: 500, repin_count: 80 }
      ],
      keywordText: 'decor',
      targetCount: 10,
      excludeBoardsAndSuggestions: true,
      excludePromoted: true,
      excludeIgnoredPins: false,
      ignoredPinSet: new Set(),
      existingDisplacedMap: new Map(),
      immediateMap: new Map(),
      baselineMap: new Map(),
      baselineSnapshotDate: null,
      globalSavesMap: new Map(),
      globalRepinsMap: new Map()
    });
    assert.deepEqual(
      [prepared.preparedPins[0].has_explicit_saves, prepared.preparedPins[0].save_count],
      [false, null],
      'Raw search card save_count === 0 without aggregated_stats or has_explicit_saves must NOT set has_explicit_saves'
    );
    assert.deepEqual(
      [prepared.preparedPins[1].has_explicit_saves, prepared.preparedPins[1].save_count],
      [true, 0]
    );

    const viralSerpPin = prepared.preparedPins[2];
    await enrichSerpPinsWithPidgetsAndHybrid({
      preparedPins: [viralSerpPin],
      baselineMap: new Map([['110000000103', { saves: 500, repins: 80, is_hydrated: true, date: '2026-03-01' }]]),
      baselineSnapshotDate: '2026-03-01',
      masterCacheMap: new Map(),
      fetchPinsBatchFromPidgetsFn: async () => new Map([
        ['110000000103', { pin_id: '110000000103', saves: 0, save_count: 0, has_explicit_saves: true, repins: 85, repin_count: 85, has_explicit_repins: true }]
      ]),
      fetchPinHybridFn: async () => ({
        ok: true,
        pinResourceChecked: true,
        pin: { pin_id: '110000000103', saves: 100, save_count: 100, has_explicit_saves: true, repins: 10, repin_count: 10, has_explicit_repins: true, created_at_pinterest: '2026-01-01T00:00:00Z' }
      })
    });
    assert.equal(viralSerpPin.save_count, 500, 'Collapsed Pidgets & Deep DNA saves must NOT overwrite 500');
    assert.equal(viralSerpPin.repin_count, 85, 'Valid Pidgets repins kept; collapsed Deep DNA repins rejected');
    assert.equal(viralSerpPin.was_live_scraped, false, 'Rejected saves must keep was_live_scraped=false');

    // Caller 2: boards-pins-hydrate.mjs
    const boardPins = await hydrateAndPersistBoardPins(createMockSql(), 10, [
      { pin_id: '110000000201', title: 'Board Pin', save_count: 500, repin_count: 100, has_explicit_repins: false, is_hydrated: true }
    ], {
      resolvedBoardId: 'b1',
      cleanUsername: 'creator_a',
      fetchPinsBatchFromPidgetsFn: async () => new Map([
        ['110000000201', { pin_id: '110000000201', saves: 100, save_count: 100, has_explicit_saves: true, repins: 10, repin_count: 10, has_explicit_repins: true }]
      ]),
      upsertCompetitorPinsFn: async () => {}
    });
    assert.equal(boardPins[0].save_count, 500);
    assert.equal(boardPins[0].repin_count, 100);
    assert.equal(boardPins[0].was_live_scraped, false);

    // Caller 3: related-pin-tracker.mjs (fallback saves=0 w/ null created_at + collapsed live backfill guard)
    const relSql = createMockSql((q) => {
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00Z' }];
      if (/FROM candidate_graph_nodes cgn/i.test(q)) {
        return [
          { seed_pin_id: '110000000300', candidate_pin_id: '110000000301', title: 'Zero Stub', saves: 0, repins: 0, pin_created_at: null },
          { seed_pin_id: '110000000300', candidate_pin_id: '110000000302', title: 'Known Saves', saves: 500, repins: 40, pin_created_at: '2026-02-01T00:00:00Z' }
        ];
      }
      return [];
    });
    await trackRelatedPinCandidatesBatch({
      sql: relSql,
      seedPinId: '110000000300',
      candidatePinIds: ['110000000301', '110000000302'],
      watchlistOnly: true,
      workspaceId: 1,
      batchHydrateFn: async () => new Map([
        ['110000000302', { pin_id: '110000000302', save_count: 0, has_explicit_saves: true, repin_count: 45, has_explicit_repins: true }]
      ])
    });
    const unwrapJson = (v) => (typeof v === 'string' ? JSON.parse(v) : (v?.value ?? v));
    const cgnUpd = relSql.calls.find((c) => /UPDATE candidate_graph_nodes cgn/i.test(c.sql));
    assert.ok(cgnUpd, 'Expected CGN backfill UPDATE');
    const cgnRows = unwrapJson(cgnUpd.values[0]);
    assert.equal(cgnRows[0].saves, null, 'Rejected collapsed saves must write NULL to CGN backfill (preserving existing saves)');
    assert.equal(cgnRows[0].repins, 45);
    const umpUpd = relSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    const umpRows = unwrapJson(umpUpd.values[0]);
    const row301 = umpRows.find((r) => r.pin_id === '110000000301');
    const row302 = umpRows.find((r) => r.pin_id === '110000000302');
    assert.equal(row301.is_hydrated, false, 'Fallback saves=0 with null pin_created_at must NOT be marked is_hydrated=true');
    assert.equal(row302.save_count, 500);
    assert.equal(row302.was_live_scraped, false);

    // Caller 4: keyword-velocity-inspect.mjs + keyword-velocity-inspect-record.mjs
    const inspected = await inspectPinsConcurrently(
      [
        { pin_id: '110000000401', keyword_id: 5, save_count: 500, repin_count: 60, is_hydrated: false, metadata: {} },
        { pin_id: '110000000402', keyword_id: 5, save_count: 500, repin_count: 60, is_hydrated: false, metadata: {} }
      ],
      { id: 5 },
      'TrackA',
      {
        forceDeepRefresh: true,
        skipJitter: true,
        batchPidgetsFn: async () => new Map(),
        fetchPinHybridFn: async (pid) => (pid === '110000000401'
          ? { ok: true, pinResourceChecked: true, pin: { pin_id: pid, saves: 0, has_explicit_saves: true, repins: 62, has_explicit_repins: true } }
          : { ok: true, pinResourceChecked: true, pin: { pin_id: pid, saves: 540, has_explicit_saves: true, repins: 64, has_explicit_repins: true } }),
        fetchPinFromPinterestFn: async () => ({ ok: false, status: 503, is_transient_error: true })
      }
    );
    const rec401 = inspected.find((r) => r.pin_id === '110000000401');
    const rec402 = inspected.find((r) => r.pin_id === '110000000402');
    assert.deepEqual([rec401.save_count, rec401.has_explicit_saves, rec401.was_live_scraped], [500, false, false]);
    assert.deepEqual([rec402.save_count, rec402.has_explicit_saves, rec402.was_live_scraped], [540, true, true]);
  });

  it('4. enforces R2-S1-P1-05 creator-velocity-pin-hydrate non-resurrection & collapsed PinResource save stripping', async () => {
    const transient503 = async () => ({ ok: false, status: 503, is_transient_error: true });

    // A: Rejected pidgetsPin without explicit repins is NEVER resurrected on PinResource/HTML 503
    const resA = await hydrateCreatorCatalogPinSource({ pin_id: '110000000501' }, {
      pidgetsPin: { pin_id: '110000000501', saves: 0, save_count: 0, has_explicit_saves: true, repins: null, has_explicit_repins: false },
      pidgetsSaves: 0,
      pidgetsHasExplicitRepins: false,
      prevSaves: 500,
      cleanExistingAnnotations: [],
      actuallyUsedPidgets: false,
      fetchPinFromPinResourceFn: transient503,
      fetchPinFromPinterestFn: transient503
    });
    assert.equal(resA.fresh, null, 'Must never resurrect rejected pidgetsPin when fallbacks fail transiently');

    // B: requireDeepFields blocks pidgets fallback completely
    const resB = await hydrateCreatorCatalogPinSource({ pin_id: '110000000502' }, {
      pidgetsPin: { pin_id: '110000000502', saves: 520, save_count: 520, has_explicit_saves: true, repins: 60, has_explicit_repins: true },
      pidgetsSaves: 520,
      pidgetsHasExplicitRepins: true,
      prevSaves: 500,
      requireDeepFields: true,
      cleanExistingAnnotations: [],
      actuallyUsedPidgets: false,
      fetchPinFromPinResourceFn: transient503,
      fetchPinFromPinterestFn: transient503
    });
    assert.equal(resB.fresh, null);

    // C: !requireDeepFields + explicit non-collapsed repins strips rejected saves to null/false
    const resC = await hydrateCreatorCatalogPinSource({ pin_id: '110000000503', repin_count: 50 }, {
      pidgetsPin: { pin_id: '110000000503', saves: 0, save_count: 0, has_explicit_saves: true, repins: 55, repin_count: 55, has_explicit_repins: true },
      pidgetsSaves: 0,
      pidgetsHasExplicitRepins: true,
      prevSaves: 500,
      requireDeepFields: false,
      cleanExistingAnnotations: ['Kitchen'],
      actuallyUsedPidgets: false,
      fetchPinFromPinResourceFn: transient503,
      fetchPinFromPinterestFn: transient503
    });
    assert.equal(resC.actuallyUsedPidgets, true);
    assert.deepEqual([resC.fresh.saves, resC.fresh.save_count, resC.fresh.has_explicit_saves, resC.fresh.repins], [null, null, false, 55]);

    // D: Collapsed repins also block repin-only fallback
    const resD = await hydrateCreatorCatalogPinSource({ pin_id: '110000000504', repin_count: 50 }, {
      pidgetsPin: { pin_id: '110000000504', saves: 0, save_count: 0, has_explicit_saves: true, repins: 5, repin_count: 5, has_explicit_repins: true },
      pidgetsSaves: 0,
      pidgetsHasExplicitRepins: true,
      prevSaves: 500,
      requireDeepFields: false,
      cleanExistingAnnotations: [],
      actuallyUsedPidgets: false,
      fetchPinFromPinResourceFn: transient503,
      fetchPinFromPinterestFn: transient503
    });
    assert.equal(resD.fresh, null);

    // E: PinResource returns collapsed saves + HTML fallback fails 503 -> strips collapsed saves from fresh
    const resE = await hydrateCreatorCatalogPinSource({ pin_id: '110000000505' }, {
      pidgetsPin: null,
      pidgetsSaves: null,
      pidgetsHasExplicitRepins: false,
      prevSaves: 500,
      cleanExistingAnnotations: [],
      actuallyUsedPidgets: false,
      fetchPinFromPinResourceFn: async () => ({
        ok: true,
        status: 200,
        pin: { pin_id: '110000000505', title: 'Authentic Deep Pin', saves: 100, save_count: 100, has_explicit_saves: true, repins: 48, has_explicit_repins: true }
      }),
      fetchPinFromPinterestFn: transient503
    });
    assert.equal(resE.fresh.title, 'Authentic Deep Pin');
    assert.deepEqual([resE.fresh.saves, resE.fresh.save_count, resE.fresh.has_explicit_saves, resE.fresh.repins], [null, null, false, 48]);
  });

  it('5. enforces P0-4 hydratePinZeroCookie child-vs-root metric isolation + metadata.root_save_count/root_repin_count + envelope.root_pin', async () => {
    const childId = '110000000601';
    const rootId = '110000000602';
    const router = {
      requestJson: async (url) => {
        if (String(url).includes(childId)) {
          return {
            ok: true,
            status: 200,
            data: {
              resource_response: {
                data: {
                  id: childId,
                  title: 'Child Repin Card',
                  created_at: '2026-03-10T00:00:00Z',
                  is_repin: true,
                  origin_pin: { id: rootId },
                  aggregated_pin_data: { aggregated_stats: { saves: 12 } },
                  repin_count: 3
                }
              }
            }
          };
        }
        return {
          ok: true,
          status: 200,
          data: {
            resource_response: {
              data: {
                id: rootId,
                title: 'Original Root Pin',
                created_at: '2025-11-01T00:00:00Z',
                is_repin: false,
                aggregated_pin_data: { aggregated_stats: { saves: 8500 } },
                repin_count: 1400
              }
            }
          }
        };
      }
    };

    const res = await hydratePinZeroCookie(childId, router, { resolveRootPin: true, nowMs: Date.parse('2026-03-15T00:00:00Z') });
    assert.equal(res.ok, true);
    assert.equal(res.pin.save_count, 12, 'P0-4: child save_count must stay authoritative to cleanId');
    assert.equal(res.pin.repin_count, 3, 'P0-4: child repin_count must stay authoritative to cleanId');
    assert.equal(res.pin.created_at_pinterest, '2025-11-01T00:00:00.000Z');
    assert.equal(res.pin.root_age_verified, true);
    assert.equal(res.pin.metadata?.root_save_count, 8500);
    assert.equal(res.pin.metadata?.root_repin_count, 1400);
    assert.equal(res.pin.metadata?.save_count, undefined, 'Must never write forbidden volatile key save_count into metadata');
    assert.equal(res.pin.metadata?.repin_count, undefined, 'Must never write forbidden volatile key repin_count into metadata');
    assert.equal(res.root_pin?.pin_id, rootId);
    assert.equal(res.root_pin?.save_count, 8500);
    assert.equal(res.root_pin?.repin_count, 1400);
  });

  it('6. enforces math-trajectory.mjs:203 intraday priorCalOpts fix & F-18 10M/10M+1 -> NULL SQL', async () => {
    const sanitized = sanitizeDossierTrajectory({
      pin_id: '110000000701',
      created_at_pinterest: '2026-02-27T00:00:00Z',
      trajectory: {
        daily_rows: [
          { snapshot_date: '2026-03-01', recorded_at: '2026-03-01T12:00:00Z', save_count: 0, repin_count: 0, is_hydrated: true },
          { snapshot_date: '2026-03-02', recorded_at: '2026-03-02T08:00:00Z', save_count: 10, repin_count: 4, is_hydrated: true },
          { snapshot_date: '2026-03-02', recorded_at: '2026-03-02T16:00:00Z', save_count: 18, repin_count: 8, is_hydrated: true }
        ]
      }
    });
    const afternoonRow = sanitized.trajectory.daily_rows[0];
    assert.equal(afternoonRow.recorded_at, '2026-03-02T16:00:00Z');
    assert.equal(afternoonRow.is_repin_hydration_jump, undefined, 'Intraday step must evaluate priorCalRepinJump with priorCalOpts (elapsedDays=1), not stepOpts (elapsedDays=0)');
    assert.equal(afternoonRow.daily_repin_velocity, 8);
    assert.equal(afternoonRow.daily_save_velocity, 18);

    const provSql = createMockSql(() => []);
    await loadPinCreatorProfileRow(provSql, '110000000702', 2, 2);
    const q = provSql.calls[0]?.sql || '';
    assert.match(q, /COALESCE\(cp\.monthly_reach, 0\) IN \(10000000, 10000001\) OR \(COALESCE\(cp\.monthly_reach, 0\) - COALESCE\(cp\.delta_reach_24h, 0\)\) IN \(10000000, 10000001\) THEN NULL::bigint ELSE cp\.delta_reach_24h END/);
    assert.match(q, /COALESCE\(cp\.profile_views, 0\) IN \(10000000, 10000001\) OR \(COALESCE\(cp\.profile_views, 0\) - COALESCE\(cp\.delta_views_24h, 0\)\) IN \(10000000, 10000001\) THEN NULL::bigint ELSE cp\.delta_views_24h END/);
    assert.match(q, /COALESCE\(cp\.follower_count, 0\) IN \(10000000, 10000001\)[\s\S]*\[1\] IN \(10000000, 10000001\)[\s\S]*\[2\] IN \(10000000, 10000001\)[\s\S]*THEN NULL::bigint[\s\S]*\[1\]::bigint[\s\S]*\[2\]::bigint/);
    assert.equal(/IN \(10000000, 10000001\)[\s\S]{0,80}THEN 0\b/.test(q), false, 'F-18 must emit NULL::bigint, never fake 0');
  });
});
