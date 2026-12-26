/**
 * tests/helpers/t02-hydration-velocity-math-tests.mjs
 *
 * Suite 02: 3-state hydration vs organic zero-save velocity math, pure sanitizeDossierTrajectory, and conviction SSOT tests.
 */

import assert from 'node:assert/strict';
import {
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta
} from '../../src/core/pinterest/index.mjs';
import { sanitizeStoredCeilingDelta } from '../../src/core/pinterest/pin-metrics.mjs';
import { calculateDailyVelocity } from '../../src/lib/math-scoring.mjs';
import {
  isRepinHydrationJump,
  isMultiStageHydrationJump,
  detectHydrationJump
} from '../../src/lib/math-hydration.mjs';
import { calculateRollingGainsFromSnapshots } from '../../src/lib/math-rolling-gains.mjs';
import { ROLLING_GAINS_7D_MIN_SPAN_DAYS } from '../../src/lib/hydration-sql.mjs';
import { sanitizeDossierTrajectory } from '../../src/lib/math-trajectory.mjs';

export function runHydrationVelocityConvictionMathTests() {
  assert.throws(() => calculateDailyVelocity(150, 100, 2), TypeError);
  assert.equal(
    calculateDailyVelocity({
      currentSaves: 150,
      baselineSaves: 100,
      currentDate: '2026-01-03T00:00:00Z',
      baselineDate: '2026-01-01T00:00:00Z'
    }),
    25
  );
  assert.equal(
    calculateDailyVelocity({
      currentSaves: 100,
      baselineSaves: 150,
      currentDate: '2026-01-02T00:00:00Z',
      baselineDate: '2026-01-01T00:00:00Z'
    }),
    0
  );

  // 3-State Hydration vs Organic Zero-Save Velocity Math
  // State 1: Unhydrated baseline (NULL -> 15 = 0; prev.is_hydrated=false 0 -> 15 = 0)
  assert.equal(detectHydrationJump(15, null, 0, 0), true, 'State 1: NULL -> 15 must be flagged as hydration jump');
  assert.equal(
    calculateDailyVelocity({
      currentSaves: 15,
      baselineSaves: null,
      currentDate: '2026-11-20T00:00:00Z',
      baselineDate: '2026-11-19T00:00:00Z'
    }),
    0,
    'State 1: NULL -> 15 velocity must be 0'
  );
  assert.equal(
    detectHydrationJump(15, 0, 0, 0, { prevIsHydrated: false }),
    true,
    'State 1: prev.is_hydrated=false 0 -> 15 must be flagged as hydration jump'
  );
  assert.equal(
    calculateDailyVelocity({
      currentSaves: 15,
      baselineSaves: 0,
      prevIsHydrated: false,
      currentDate: '2026-11-20T00:00:00Z',
      baselineDate: '2026-11-19T00:00:00Z'
    }),
    0,
    'State 1: prev.is_hydrated=false 0 -> 15 velocity must be 0'
  );

  // State 2: Explicitly hydrated zero -> genuine organic newborn growth
  assert.equal(
    detectHydrationJump(12, 0, 4, 0, { prevIsHydrated: true, elapsedDays: 1 }),
    false,
    'State 2: hydrated 0 -> 12 must NOT be flagged as hydration jump'
  );
  assert.equal(
    calculateDailyVelocity({
      currentSaves: 12,
      baselineSaves: 0,
      currentRepins: 4,
      baselineRepins: 0,
      prevIsHydrated: true,
      currentDate: '2026-11-20T00:00:00Z',
      baselineDate: '2026-11-19T00:00:00Z'
    }),
    12,
    'State 2: hydrated 0 -> 12 velocity must equal 12'
  );
  assert.equal(
    detectHydrationJump(35, 0, 8, 0, { prevIsHydrated: true, elapsedDays: 1, pinAgeDays: 7 }),
    false,
    'State 2: hydrated newborn <=14d 0 -> 35 must NOT be flagged as hydration jump'
  );
  assert.equal(
    calculateDailyVelocity({
      currentSaves: 35,
      baselineSaves: 0,
      currentRepins: 8,
      baselineRepins: 0,
      prevIsHydrated: true,
      pinAgeDays: 7,
      currentDate: '2026-11-20T00:00:00Z',
      baselineDate: '2026-11-19T00:00:00Z'
    }),
    35,
    'State 2: hydrated newborn <=14d 0 -> 35 velocity must equal 35'
  );

  // State 3: Delayed lifetime counter spike suppression (0->50, 0->500, age>14d 0->30, curRepins>=25)
  assert.equal(
    detectHydrationJump(50, 0, 8, 0, { prevIsHydrated: true, elapsedDays: 1, pinAgeDays: 7 }),
    true,
    'State 3: hydrated 0 -> 50 must be suppressed'
  );
  assert.equal(
    calculateDailyVelocity({
      currentSaves: 50,
      baselineSaves: 0,
      currentRepins: 8,
      baselineRepins: 0,
      prevIsHydrated: true,
      pinAgeDays: 7,
      currentDate: '2026-11-20T00:00:00Z',
      baselineDate: '2026-11-19T00:00:00Z'
    }),
    0
  );
  assert.equal(
    calculateDailyVelocity({
      currentSaves: 500,
      baselineSaves: 0,
      currentRepins: 10,
      baselineRepins: 0,
      prevIsHydrated: true,
      pinAgeDays: 7,
      currentDate: '2026-11-20T00:00:00Z',
      baselineDate: '2026-11-19T00:00:00Z'
    }),
    0,
    'State 3: hydrated 0 -> 500 must be suppressed to 0'
  );
  assert.equal(
    calculateDailyVelocity({
      currentSaves: 30,
      baselineSaves: 0,
      currentRepins: 5,
      baselineRepins: 0,
      prevIsHydrated: true,
      pinAgeDays: 20,
      currentDate: '2026-11-20T00:00:00Z',
      baselineDate: '2026-11-19T00:00:00Z'
    }),
    0,
    'State 3: age > 14d 0 -> 30 must be suppressed to 0'
  );
  assert.equal(
    calculateDailyVelocity({
      currentSaves: 12,
      baselineSaves: 0,
      currentRepins: 25,
      baselineRepins: 0,
      prevIsHydrated: true,
      pinAgeDays: 5,
      currentDate: '2026-11-20T00:00:00Z',
      baselineDate: '2026-11-19T00:00:00Z'
    }),
    0,
    'State 3: curRepins >= 25 on 0 -> 12 must be suppressed to 0'
  );

  assert.equal(isRepinHydrationJump(0, 50), true, '0 -> 50 repin jump must trigger hydration jump');
  assert.equal(isRepinHydrationJump(0, 5), false, '0 -> 5 organic growth must not trigger hydration jump');
  assert.equal(isMultiStageHydrationJump({ prevSaves: 0, currSaves: 500 }), true);

  // isRepinHydrationJump object-pair State 1 / State 2 / State 3 parity
  assert.equal(
    isRepinHydrationJump({ save_count: 0, repin_count: 0 }, { save_count: 0, repin_count: 10 }),
    true,
    'State 1: omitted is_hydrated on 0/0 -> 0/10 must flag repin hydration jump'
  );
  assert.equal(
    isRepinHydrationJump({ save_count: 0, repin_count: 0, is_hydrated: false }, { save_count: 12, repin_count: 8 }),
    true,
    'State 1: explicit is_hydrated=false on 0/0 -> 12/8 must flag repin hydration jump'
  );
  assert.equal(
    isRepinHydrationJump({ save_count: 0, repin_count: 0, is_hydrated: true }, { save_count: 12, repin_count: 8 }),
    false,
    'State 2: hydrated 0/0 -> 12/8 organic growth must NOT flag repin hydration jump'
  );
  assert.equal(
    isRepinHydrationJump(
      { save_count: 0, repin_count: 0, is_hydrated: true },
      { save_count: 35, repin_count: 10 },
      { pinAgeDays: 5, elapsedDays: 1 }
    ),
    false,
    'State 2: hydrated newborn <=14d 0/0 -> 35/10 must NOT flag repin hydration jump'
  );
  assert.equal(
    isRepinHydrationJump({ save_count: 0, repin_count: 0, is_hydrated: true }, { save_count: 12, repin_count: 25 }),
    true,
    'State 3: hydrated 0/0 -> repin_count=25 spike must flag repin hydration jump'
  );
  assert.equal(
    isRepinHydrationJump(
      { save_count: 0, repin_count: 0, is_hydrated: true },
      { save_count: 50, repin_count: 10 },
      { pinAgeDays: 5, elapsedDays: 1 }
    ),
    true,
    'State 3: hydrated 0/0 -> save_count=50 spike must flag repin hydration jump'
  );

  assert.equal(detectHydrationJump(50, 0, 0, 0), true);
  assert.equal(detectHydrationJump(600, 50, 0, 0), false);
  assert.equal(detectHydrationJump(1200, 50, 0, 0), false);
  assert.equal(detectHydrationJump(2200, 50, 0, 0), true);
  assert.equal(detectHydrationJump(10000, 1000, 0, 0), true);

  const rolling = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-01-01', save_count: 100, repin_count: 20 },
    { recorded_date: '2026-01-06', save_count: 250, repin_count: 60 },
    { recorded_date: '2026-01-08', save_count: 400, repin_count: 110 }
  ]);
  assert.ok(rolling.gains_7d >= 150);
  assert.deepEqual(['gains_5d' in rolling, 'gains_10d' in rolling, 'gains_15d' in rolling], [false, false, false]);

  const withJump = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-20', save_count: 520, repin_count: 120 },
    { recorded_date: '2026-11-19', save_count: 500, repin_count: 100 },
    { recorded_date: '2026-11-18', save_count: 0, repin_count: 0 }
  ], '2026-11-20');
  assert.equal(withJump.delta_saves_24h, 20);
  assert.equal(withJump.gains_7d, null);

  // Omitted prevIsHydrated on prev=0 must default to State 1 unhydrated (matching SQL COALESCE(prev.is_hydrated, FALSE))
  assert.equal(
    detectHydrationJump(12, 0, 4, 0),
    true,
    'Omitted prevIsHydrated on 0 -> 12 must suppress as State 1 unhydrated jump'
  );

  // calculateRollingGainsFromSnapshots 3-State Regression Assertions
  assert.equal(ROLLING_GAINS_7D_MIN_SPAN_DAYS, 7, 'ROLLING_GAINS_7D_MIN_SPAN_DAYS SSOT must be 7');

  // Strict >= 7d span gate: 5-day and 6-day spans MUST return gains_7d === null
  const rgSpan5d = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-15', save_count: 100, is_hydrated: true, repin_count: 10 },
    { recorded_date: '2026-11-19', save_count: 180, is_hydrated: true, repin_count: 18 },
    { recorded_date: '2026-11-20', save_count: 200, is_hydrated: true, repin_count: 20 }
  ], '2026-11-20');
  assert.equal(rgSpan5d.gains_7d, null, '5-day snapshot span must NEVER emit gains_7d (strict >= 7d SSOT)');
  assert.equal(rgSpan5d.delta_saves_24h, 20);

  const rgSpan6d = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-14', save_count: 100, is_hydrated: true, repin_count: 10 },
    { recorded_date: '2026-11-20', save_count: 220, is_hydrated: true, repin_count: 20 }
  ], '2026-11-20');
  assert.equal(rgSpan6d.gains_7d, null, '6-day snapshot span must NEVER emit gains_7d (strict >= 7d SSOT)');

  // When both a 5d and a 9d baseline exist, candidate selection MUST choose the >= 7d baseline, never the 5d snapshot
  const rgPreferGe7d = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-11', save_count: 100, is_hydrated: true, repin_count: 10 },
    { recorded_date: '2026-11-15', save_count: 180, is_hydrated: true, repin_count: 18 },
    { recorded_date: '2026-11-20', save_count: 250, is_hydrated: true, repin_count: 25 }
  ], '2026-11-20');
  assert.equal(rgPreferGe7d.gains_7d, 150, 'Baseline selection must skip <7d snapshots and use >=7d baseline');

  // State 1: { save_count: null, is_hydrated: false } -> 15, { save_count: 0, is_hydrated: false } -> 15, and omitted is_hydrated { save_count: 0 } -> 15
  const rgState1Null = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-13', save_count: null, is_hydrated: false, repin_count: null },
    { recorded_date: '2026-11-19', save_count: null, is_hydrated: false, repin_count: null },
    { recorded_date: '2026-11-20', save_count: 15, is_hydrated: true, repin_count: 3 }
  ], '2026-11-20');
  assert.equal(rgState1Null.daily_save_velocity, 0);
  assert.equal(rgState1Null.delta_saves_24h, null);
  assert.equal(rgState1Null.gains_7d, null);

  const rgState1ZeroUnhyd = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-13', save_count: 0, is_hydrated: false, repin_count: 0 },
    { recorded_date: '2026-11-19', save_count: 0, is_hydrated: false, repin_count: 0 },
    { recorded_date: '2026-11-20', save_count: 15, is_hydrated: true, repin_count: 3 }
  ], '2026-11-20');
  assert.equal(rgState1ZeroUnhyd.daily_save_velocity, 0);
  assert.equal(rgState1ZeroUnhyd.delta_saves_24h, null);
  assert.equal(rgState1ZeroUnhyd.gains_7d, null);

  const rgState1ZeroOmitted = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-13', save_count: 0, repin_count: 0 },
    { recorded_date: '2026-11-19', save_count: 0, repin_count: 0 },
    { recorded_date: '2026-11-20', save_count: 15, is_hydrated: true, repin_count: 3 }
  ], '2026-11-20');
  assert.equal(rgState1ZeroOmitted.daily_save_velocity, 0);
  assert.equal(rgState1ZeroOmitted.delta_saves_24h, null);
  assert.equal(rgState1ZeroOmitted.gains_7d, null);

  // State 2: multi-day organic growth from hydrated 0 over 7-day span (0->12 and 0->60)
  const rgOrganic12 = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-13', save_count: 0, is_hydrated: true, repin_count: 0 },
    { recorded_date: '2026-11-15', save_count: 2, is_hydrated: true, repin_count: 1 },
    { recorded_date: '2026-11-16', save_count: 5, is_hydrated: true, repin_count: 2 },
    { recorded_date: '2026-11-18', save_count: 7, is_hydrated: true, repin_count: 3 },
    { recorded_date: '2026-11-19', save_count: 10, is_hydrated: true, repin_count: 4 },
    { recorded_date: '2026-11-20', save_count: 12, is_hydrated: true, repin_count: 5 }
  ], '2026-11-20');
  assert.equal(rgOrganic12.gains_7d, 12, 'Multi-day organic growth 0->12 from hydrated 0 must yield gains_7d === 12');

  const rgOrganic60 = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-13', save_count: 0, is_hydrated: true, repin_count: 0 },
    { recorded_date: '2026-11-15', save_count: 12, is_hydrated: true, repin_count: 3 },
    { recorded_date: '2026-11-16', save_count: 24, is_hydrated: true, repin_count: 6 },
    { recorded_date: '2026-11-18', save_count: 36, is_hydrated: true, repin_count: 9 },
    { recorded_date: '2026-11-19', save_count: 48, is_hydrated: true, repin_count: 12 },
    { recorded_date: '2026-11-20', save_count: 60, is_hydrated: true, repin_count: 15 }
  ], '2026-11-20');
  assert.equal(rgOrganic60.gains_7d, 60, 'Multi-day organic growth 0->60 from hydrated 0 must yield gains_7d === 60');

  // State 3: single-step spike (0->50 in 1 day with is_hydrated: true over 7-day span) => gains_7d === 0
  const rgSpike50 = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-13', save_count: 0, is_hydrated: true, repin_count: 0 },
    { recorded_date: '2026-11-19', save_count: 0, is_hydrated: true, repin_count: 0 },
    { recorded_date: '2026-11-20', save_count: 50, is_hydrated: true, repin_count: 5 }
  ], '2026-11-20');
  assert.equal(rgSpike50.gains_7d, 0, 'Single-step 0->50 spike over rolling 7d window must suppress gains_7d to 0');
  assert.equal(rgSpike50.daily_save_velocity, 0);

  // 3+ snapshot newborn rolling-gains with created_at_pinterest ONLY on latest snapshot (snaps[0]), same-day dedup & >14d age gate
  const rgNewborn35 = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: true, created_at_pinterest: '2026-11-12T00:00:00Z' },
    { recorded_date: '2026-11-16', save_count: 35, repin_count: 6, is_hydrated: true },
    { recorded_date: '2026-11-13', save_count: 0, repin_count: 0, is_hydrated: true }
  ], '2026-11-20');
  assert.equal(
    rgNewborn35.gains_7d,
    35,
    '3-snapshot newborn (<=14d) 0->35->35 with created_at_pinterest only on snaps[0] must yield gains_7d === 35'
  );

  // Same-day byDayMap dedup: second 2026-11-20 entry with created_at_pinterest: null & is_hydrated: undefined must preserve both
  const rgNewbornDedup = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: true, created_at_pinterest: '2026-11-12T00:00:00Z' },
    { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: undefined, created_at_pinterest: null },
    { recorded_date: '2026-11-16', save_count: 35, repin_count: 6, is_hydrated: true },
    { recorded_date: '2026-11-13', save_count: 0, repin_count: 0, is_hydrated: true }
  ], '2026-11-20');
  assert.equal(
    rgNewbornDedup.gains_7d,
    35,
    'Same-day dedup with trailing null created_at_pinterest and undefined is_hydrated must preserve gains_7d === 35'
  );

  // Same-day byDayMap dedup: when both same-day Day-0 entries omit is_hydrated, must NOT fabricate is_hydrated=true
  const rgOmittedDay0Dedup = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: true, created_at_pinterest: '2026-11-12T00:00:00Z' },
    { recorded_date: '2026-11-16', save_count: 35, repin_count: 6, is_hydrated: true },
    { recorded_date: '2026-11-13', save_count: 0, repin_count: 0 },
    { recorded_date: '2026-11-13', save_count: 0, repin_count: 0 }
  ], '2026-11-20');
  assert.equal(
    rgOmittedDay0Dedup.gains_7d,
    null,
    'Same-day Day-0 dedup omitting is_hydrated must never fabricate is_hydrated=true (gains_7d === null)'
  );

  // Age > 14d on identical 0 -> 35 -> 35 history must suppress as State 3 spike (gains_7d === 0)
  const rgOldPin35 = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: true, created_at_pinterest: '2026-01-01T00:00:00Z' },
    { recorded_date: '2026-11-16', save_count: 35, repin_count: 6, is_hydrated: true },
    { recorded_date: '2026-11-13', save_count: 0, repin_count: 0, is_hydrated: true }
  ], '2026-11-20');
  assert.equal(
    rgOldPin35.gains_7d,
    0,
    'Age > 14d pin on 0->35->35 history must suppress State 3 spike (gains_7d === 0)'
  );

  // V-22 parity: hydrated 0->0 === 0, unhydrated 0->0 === null, mid-window jump === 0, stale/gap > 10d === null
  const rgHydZeroFlat = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-13', save_count: 0, repin_count: 0, is_hydrated: true },
    { recorded_date: '2026-11-20', save_count: 0, repin_count: 0, is_hydrated: true }
  ], '2026-11-20');
  assert.equal(rgHydZeroFlat.gains_7d, 0, 'Hydrated 0->0 over >=7d must return 0 (matching SQL ws_gains_7d)');

  const rgUnhydZeroFlat = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-13', save_count: 0, repin_count: 0, is_hydrated: false },
    { recorded_date: '2026-11-20', save_count: 0, repin_count: 0, is_hydrated: true }
  ], '2026-11-20');
  assert.equal(rgUnhydZeroFlat.gains_7d, null, 'Unhydrated base 0->0 over >=7d must return null');

  const rgMidWindowJump = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-13', save_count: 100, repin_count: 10, is_hydrated: true },
    { recorded_date: '2026-11-17', save_count: 0, repin_count: 0, is_hydrated: false },
    { recorded_date: '2026-11-20', save_count: 500, repin_count: 50, is_hydrated: true }
  ], '2026-11-20');
  assert.equal(rgMidWindowJump.gains_7d, 0, 'Mid-window 100/hyd -> 0/unhyd -> 500/hyd must suppress gains_7d to 0');

  const rgStale10d = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-03', save_count: 100, repin_count: 10, is_hydrated: true },
    { recorded_date: '2026-11-10', save_count: 200, repin_count: 20, is_hydrated: true }
  ], '2026-11-20');
  assert.equal(rgStale10d.gains_7d, null, '10d-stale latest snapshot must return null gains_7d');

  const rgGap10d = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-10', save_count: 100, repin_count: 10, is_hydrated: true },
    { recorded_date: '2026-11-20', save_count: 240, repin_count: 25, is_hydrated: true }
  ], '2026-11-20');
  assert.equal(rgGap10d.gains_7d, 140, '10d baseline gap (<= MAX_7D_BASELINE_GAP_DAYS) must emit exact delta');

  const rgGap11d = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-09', save_count: 100, repin_count: 10, is_hydrated: true },
    { recorded_date: '2026-11-20', save_count: 240, repin_count: 25, is_hydrated: true }
  ], '2026-11-20');
  assert.equal(rgGap11d.gains_7d, null, '11d baseline gap (> MAX_7D_BASELINE_GAP_DAYS) must return null');

  assert.equal(normalizeCeilingMetric(PINTEREST_CEILING_VALUE), PINTEREST_CEILING_VALUE);
  assert.equal(sanitizeCeilingDelta(PINTEREST_CEILING_VALUE, PINTEREST_CEILING_VALUE + 500), 0);
  assert.equal(sanitizeStoredCeilingDelta(PINTEREST_CEILING_VALUE + 500, 500), 0);

  // Pure non-mutating sanitizeDossierTrajectory
  const rawDossier = {
    pin_id: '777777777777',
    save_count: 500,
    daily_trajectory: [
      { recorded_date: '2026-11-18', save_count: 0, repin_count: 0, delta_saves: 0, daily_save_velocity: 0 },
      { recorded_date: '2026-11-19', save_count: 500, repin_count: 100, delta_saves: 500, daily_save_velocity: 500 }
    ]
  };
  const snapshotBefore = JSON.stringify(rawDossier);
  const sanitized = sanitizeDossierTrajectory(rawDossier);
  assert.equal(JSON.stringify(rawDossier), snapshotBefore, 'sanitizeDossierTrajectory must never mutate caller input');
  assert.notEqual(sanitized.daily_trajectory, rawDossier.daily_trajectory);
  const jumpEntry = sanitized.daily_trajectory.find((d) => d.recorded_date === '2026-11-19');
  assert.equal(jumpEntry.daily_save_velocity, 0);

  // Hydrated newborn 0 -> 12 preserved vs unhydrated 0 -> 12 zeroed in sanitizeDossierTrajectory
  const hydratedOrganic = sanitizeDossierTrajectory({
    pin_id: '777777777778',
    created_at_pinterest: '2026-11-15T00:00:00Z',
    save_count: 12,
    daily_trajectory: [
      { recorded_date: '2026-11-18', save_count: 0, repin_count: 0, is_hydrated: true, delta_saves: 0, daily_save_velocity: 0 },
      { recorded_date: '2026-11-19', save_count: 12, repin_count: 4, is_hydrated: true, delta_saves: 12, daily_save_velocity: 12 }
    ]
  });
  assert.equal(
    hydratedOrganic.daily_trajectory.find((d) => d.recorded_date === '2026-11-19')?.daily_save_velocity,
    12,
    'sanitizeDossierTrajectory must preserve organic velocity when prior day is hydrated 0'
  );
  const unhydratedJump = sanitizeDossierTrajectory({
    pin_id: '777777777779',
    created_at_pinterest: '2026-11-15T00:00:00Z',
    save_count: 12,
    daily_trajectory: [
      { recorded_date: '2026-11-18', save_count: 0, repin_count: 0, is_hydrated: false, delta_saves: 0, daily_save_velocity: 0 },
      { recorded_date: '2026-11-19', save_count: 12, repin_count: 4, is_hydrated: true, delta_saves: 12, daily_save_velocity: 12 }
    ]
  });
  assert.equal(
    unhydratedJump.daily_trajectory.find((d) => d.recorded_date === '2026-11-19')?.daily_save_velocity,
    0,
    'sanitizeDossierTrajectory must zero velocity when prior day has is_hydrated=false'
  );
}
