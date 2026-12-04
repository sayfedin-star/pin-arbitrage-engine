/**
 * tests/helpers/t02-hydration-velocity-math-tests.mjs
 *
 * Suite 02: 3-state hydration vs organic zero-save velocity math, pure sanitizeDossierTrajectory, and conviction SSOT tests.
 */

import assert from 'node:assert/strict';
import {
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta,
  sanitizeStoredCeilingDelta
} from '../../src/core/pinterest/index.mjs';
import {
  calculateDailyVelocity,
  isRepinHydrationJump,
  isMultiStageHydrationJump,
  calculateRollingGainsFromSnapshots,
  computeCrossPillarConvictionScore,
  evaluateCanonicalHydrationRules,
  sanitizeDossierTrajectory
} from '../../src/lib/math.mjs';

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
  assert.equal(evaluateCanonicalHydrationRules(15, null, 0, 0), true, 'State 1: NULL -> 15 must be flagged as hydration jump');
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
    evaluateCanonicalHydrationRules(15, 0, 0, 0, { prevIsHydrated: false }),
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
    evaluateCanonicalHydrationRules(12, 0, 4, 0, { prevIsHydrated: true, elapsedDays: 1 }),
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
    evaluateCanonicalHydrationRules(35, 0, 8, 0, { prevIsHydrated: true, elapsedDays: 1, pinAgeDays: 7 }),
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
    evaluateCanonicalHydrationRules(50, 0, 8, 0, { prevIsHydrated: true, elapsedDays: 1, pinAgeDays: 7 }),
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

  assert.equal(evaluateCanonicalHydrationRules(50, 0, 0, 0), true);
  assert.equal(evaluateCanonicalHydrationRules(600, 50, 0, 0), false);
  assert.equal(evaluateCanonicalHydrationRules(1200, 50, 0, 0), false);
  assert.equal(evaluateCanonicalHydrationRules(2200, 50, 0, 0), true);
  assert.equal(evaluateCanonicalHydrationRules(10000, 1000, 0, 0), true);

  const rolling = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-01-01', save_count: 100, repin_count: 20 },
    { recorded_date: '2026-01-06', save_count: 250, repin_count: 60 },
    { recorded_date: '2026-01-08', save_count: 400, repin_count: 110 }
  ]);
  assert.ok(rolling.gains_7d >= 150);

  const withJump = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-20', save_count: 520, repin_count: 120 },
    { recorded_date: '2026-11-19', save_count: 500, repin_count: 100 },
    { recorded_date: '2026-11-18', save_count: 0, repin_count: 0 }
  ], '2026-11-20');
  assert.equal(withJump.delta_saves_24h, 20);
  assert.equal(withJump.gains_7d, null);

  // Omitted prevIsHydrated on prev=0 must default to State 1 unhydrated (matching SQL COALESCE(prev.is_hydrated, FALSE))
  assert.equal(
    evaluateCanonicalHydrationRules(12, 0, 4, 0),
    true,
    'Omitted prevIsHydrated on 0 -> 12 must suppress as State 1 unhydrated jump'
  );

  // calculateRollingGainsFromSnapshots 3-State Regression Assertions
  // State 1: { save_count: null, is_hydrated: false } -> 15, { save_count: 0, is_hydrated: false } -> 15, and omitted is_hydrated { save_count: 0 } -> 15
  const rgState1Null = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-15', save_count: null, is_hydrated: false, repin_count: null },
    { recorded_date: '2026-11-19', save_count: null, is_hydrated: false, repin_count: null },
    { recorded_date: '2026-11-20', save_count: 15, is_hydrated: true, repin_count: 3 }
  ], '2026-11-20');
  assert.equal(rgState1Null.daily_save_velocity, 0);
  assert.equal(rgState1Null.delta_saves_24h, null);
  assert.equal(rgState1Null.gains_5d, null);

  const rgState1ZeroUnhyd = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-15', save_count: 0, is_hydrated: false, repin_count: 0 },
    { recorded_date: '2026-11-19', save_count: 0, is_hydrated: false, repin_count: 0 },
    { recorded_date: '2026-11-20', save_count: 15, is_hydrated: true, repin_count: 3 }
  ], '2026-11-20');
  assert.equal(rgState1ZeroUnhyd.daily_save_velocity, 0);
  assert.equal(rgState1ZeroUnhyd.delta_saves_24h, null);
  assert.equal(rgState1ZeroUnhyd.gains_5d, null);

  const rgState1ZeroOmitted = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-15', save_count: 0, repin_count: 0 },
    { recorded_date: '2026-11-19', save_count: 0, repin_count: 0 },
    { recorded_date: '2026-11-20', save_count: 15, is_hydrated: true, repin_count: 3 }
  ], '2026-11-20');
  assert.equal(rgState1ZeroOmitted.daily_save_velocity, 0);
  assert.equal(rgState1ZeroOmitted.delta_saves_24h, null);
  assert.equal(rgState1ZeroOmitted.gains_5d, null);

  // State 2: multi-day organic growth from hydrated 0 (0->2->5->7->10->12 and 0->12->24->36->48->60)
  const rgOrganic12 = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-15', save_count: 0, is_hydrated: true, repin_count: 0 },
    { recorded_date: '2026-11-16', save_count: 2, is_hydrated: true, repin_count: 1 },
    { recorded_date: '2026-11-17', save_count: 5, is_hydrated: true, repin_count: 2 },
    { recorded_date: '2026-11-18', save_count: 7, is_hydrated: true, repin_count: 3 },
    { recorded_date: '2026-11-19', save_count: 10, is_hydrated: true, repin_count: 4 },
    { recorded_date: '2026-11-20', save_count: 12, is_hydrated: true, repin_count: 5 }
  ], '2026-11-20');
  assert.equal(rgOrganic12.gains_5d, 12, 'Multi-day organic growth 0->12 from hydrated 0 must yield gains_5d === 12');

  const rgOrganic60 = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-15', save_count: 0, is_hydrated: true, repin_count: 0 },
    { recorded_date: '2026-11-16', save_count: 12, is_hydrated: true, repin_count: 3 },
    { recorded_date: '2026-11-17', save_count: 24, is_hydrated: true, repin_count: 6 },
    { recorded_date: '2026-11-18', save_count: 36, is_hydrated: true, repin_count: 9 },
    { recorded_date: '2026-11-19', save_count: 48, is_hydrated: true, repin_count: 12 },
    { recorded_date: '2026-11-20', save_count: 60, is_hydrated: true, repin_count: 15 }
  ], '2026-11-20');
  assert.equal(rgOrganic60.gains_5d, 60, 'Multi-day organic growth 0->60 from hydrated 0 must yield gains_5d === 60');

  // State 3: single-step spike (0->50 in 1 day with is_hydrated: true over 5-day window) => gains_5d === 0
  const rgSpike50 = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-15', save_count: 0, is_hydrated: true, repin_count: 0 },
    { recorded_date: '2026-11-19', save_count: 0, is_hydrated: true, repin_count: 0 },
    { recorded_date: '2026-11-20', save_count: 50, is_hydrated: true, repin_count: 5 }
  ], '2026-11-20');
  assert.equal(rgSpike50.gains_5d, 0, 'Single-step 0->50 spike over 5-day window must suppress gains_5d to 0');
  assert.equal(rgSpike50.daily_save_velocity, 0);

  // 3+ snapshot newborn rolling-gains with created_at_pinterest ONLY on latest snapshot (snaps[0]), same-day dedup & >14d age gate
  const rgNewborn35 = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: true, created_at_pinterest: '2026-11-14T00:00:00Z' },
    { recorded_date: '2026-11-16', save_count: 35, repin_count: 6, is_hydrated: true },
    { recorded_date: '2026-11-15', save_count: 0, repin_count: 0, is_hydrated: true }
  ], '2026-11-20');
  assert.equal(
    rgNewborn35.gains_5d,
    35,
    '3-snapshot newborn (<=14d) 0->35->35 with created_at_pinterest only on snaps[0] must yield gains_5d === 35'
  );

  // Same-day byDayMap dedup: second 2026-11-20 entry with created_at_pinterest: null & is_hydrated: undefined must preserve both
  const rgNewbornDedup = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: true, created_at_pinterest: '2026-11-14T00:00:00Z' },
    { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: undefined, created_at_pinterest: null },
    { recorded_date: '2026-11-16', save_count: 35, repin_count: 6, is_hydrated: true },
    { recorded_date: '2026-11-15', save_count: 0, repin_count: 0, is_hydrated: true }
  ], '2026-11-20');
  assert.equal(
    rgNewbornDedup.gains_5d,
    35,
    'Same-day dedup with trailing null created_at_pinterest and undefined is_hydrated must preserve gains_5d === 35'
  );

  // Same-day byDayMap dedup: when both same-day Day-0 entries omit is_hydrated, must NOT fabricate is_hydrated=true
  const rgOmittedDay0Dedup = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: true, created_at_pinterest: '2026-11-14T00:00:00Z' },
    { recorded_date: '2026-11-16', save_count: 35, repin_count: 6, is_hydrated: true },
    { recorded_date: '2026-11-15', save_count: 0, repin_count: 0 },
    { recorded_date: '2026-11-15', save_count: 0, repin_count: 0 }
  ], '2026-11-20');
  assert.equal(
    rgOmittedDay0Dedup.gains_5d,
    null,
    'Same-day Day-0 dedup omitting is_hydrated must never fabricate is_hydrated=true (gains_5d === null)'
  );

  // Age > 14d on identical 0 -> 35 -> 35 history must suppress as State 3 spike (gains_5d === 0)
  const rgOldPin35 = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-20', save_count: 35, repin_count: 8, is_hydrated: true, created_at_pinterest: '2026-01-01T00:00:00Z' },
    { recorded_date: '2026-11-16', save_count: 35, repin_count: 6, is_hydrated: true },
    { recorded_date: '2026-11-15', save_count: 0, repin_count: 0, is_hydrated: true }
  ], '2026-11-20');
  assert.equal(
    rgOldPin35.gains_5d,
    0,
    'Age > 14d pin on 0->35->35 history must suppress State 3 spike (gains_5d === 0)'
  );

  const score = computeCrossPillarConvictionScore({
    save_count: 1200,
    repin_count: 300,
    daily_save_velocity: 45,
    is_serp_ranked: true,
    is_competitor: true,
    domain: 'youtube.com'
  });
  assert.ok(score && Number.isFinite(score.conviction_score) && score.conviction_score > 0);
  assert.ok(score.pillar_convergence_count >= 1);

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
