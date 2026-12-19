/**
 * Velocity & Anscombe Inflection Scoring
 */

import { parseNullableFiniteNumber, detectHydrationJump, isRepinHydrationJump } from './math-hydration.mjs';
import { PINTEREST_METRIC_CEILING, PINTEREST_SAVE_CEILING_CAP } from './hydration-sql.mjs';

/**
 * Calculates time-normalized daily save velocity between two snapshot dates:
 * MAX(0, (curr_saves - prev_saves) / days_diff)
 * [INVARIANT: UTC-MIDNIGHT-NORMALIZED-VELOCITY]
 *
 * Normalizes elapsed time to pure UTC calendar days (midnight-to-midnight)
 * to prevent intraday hour bias and NaN poisoning.
 * Enforces 3-State Hydration vs Organic Zero-Save rules (never coercing null baselineSaves to 0).
 *
 * @param {object} params
 * @param {number|string|null} params.currentSaves - Current confirmed saves count
 * @param {number|string|null} params.baselineSaves - Previous baseline saves count
 * @param {number|string|null} [params.currentRepins] - Current confirmed repins count
 * @param {number|string|null} [params.baselineRepins] - Previous baseline repins count
 * @param {Date|string|number} [params.currentDate] - Current crawl date / timestamp
 * @param {Date|string|number} [params.baselineDate] - Previous baseline snapshot date
 * @param {boolean} [params.prevIsHydrated] - Whether the baseline snapshot was explicitly hydrated
 * @param {boolean} [params.baselineIsHydrated] - Alias for prevIsHydrated
 * @param {number|null} [params.pinAgeDays] - Optional known pin age in days
 * @param {Date|string|null} [params.pinCreatedAt] - Creation timestamp on Pinterest
 * @param {number} [params.maxCap=25000] - Bot-spike sanity cap
 * @returns {number} Daily save velocity (saves/day)
 */
export function calculateDailyVelocity(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new TypeError(
      '[calculateDailyVelocity] Positional arguments are forbidden. Expected options object: { currentSaves, baselineSaves, currentDate, baselineDate, maxCap }'
    );
  }

  const {
    currentSaves,
    baselineSaves,
    currentRepins = 0,
    baselineRepins = 0,
    currentDate = new Date(),
    baselineDate = null,
    maxCap = PINTEREST_SAVE_CEILING_CAP,
    prevIsHydrated = undefined,
    baselineIsHydrated = undefined,
    pinAgeDays = undefined,
    pinCreatedAt = undefined,
    createdAt = undefined,
    created_at_pinterest = undefined
  } = params;

  // CRITICAL: NEVER coerce null/undefined/'' baselineSaves or currentSaves to 0 via Number()
  const curSavesNum = parseNullableFiniteNumber(currentSaves);
  const baseSavesNum = parseNullableFiniteNumber(baselineSaves);
  const curRepinsNum = parseNullableFiniteNumber(params.currentRepins ?? params.curRepins ?? currentRepins) ?? 0;
  const baseRepinsNum = parseNullableFiniteNumber(params.baselineRepins ?? params.prevRepins ?? baselineRepins) ?? 0;
  const capNum = Number.isFinite(Number(maxCap)) && Number(maxCap) > 0 ? Number(maxCap) : PINTEREST_SAVE_CEILING_CAP;

  // State 1 & Anti-NaN guard: unhydrated / null current or baseline saves -> velocity 0
  if (curSavesNum === null || baseSavesNum === null) {
    return 0;
  }

  // Without a verified prior snapshot timestamp, daily delta is unmeasurable (0)
  if (!baselineDate) {
    return 0;
  }

  const curD = currentDate instanceof Date ? currentDate : new Date(currentDate);
  const baseD = baselineDate instanceof Date ? baselineDate : new Date(baselineDate);

  if (isNaN(curD.getTime()) || isNaN(baseD.getTime())) {
    return 0;
  }

  // Pure UTC Calendar Day normalization (midnight-to-midnight)
  const curUtcMidnight = Date.UTC(curD.getUTCFullYear(), curD.getUTCMonth(), curD.getUTCDate());
  const baseUtcMidnight = Date.UTC(baseD.getUTCFullYear(), baseD.getUTCMonth(), baseD.getUTCDate());

  const msDiff = curUtcMidnight - baseUtcMidnight;
  if (msDiff < 0) {
    return 0;
  }
  const rawUtcElapsedDays = Math.round(msDiff / 86400000);
  const daysElapsed = Math.max(1, rawUtcElapsedDays);

  // Suppress Pinterest 10,000,001 (10M+) unauthenticated ceiling sentinel transitions on BOTH endpoints
  if (curSavesNum >= PINTEREST_METRIC_CEILING || baseSavesNum >= PINTEREST_METRIC_CEILING) {
    return 0;
  }

  const rawDelta = Math.max(0, curSavesNum - baseSavesNum);
  if (rawDelta === 0) {
    return 0;
  }

  const resolvedPrevHydrated = prevIsHydrated ?? baselineIsHydrated;

  // [INVARIANT: ANTI-HYDRATION-SPIKE]
  // When detectHydrationJump is true, transition represents an unhydrated or delayed lifetime spike,
  // not an authentic 24h velocity. Strictly return 0.
  if (detectHydrationJump({
    currentSaves: curSavesNum,
    baselineSaves: baseSavesNum,
    currentRepins: curRepinsNum,
    baselineRepins: baseRepinsNum,
    prevIsHydrated: resolvedPrevHydrated,
    elapsedDays: rawUtcElapsedDays,
    pinAgeDays: pinAgeDays ?? params.pin_age_days ?? params.ageDays ?? params.age_days,
    pinCreatedAt: pinCreatedAt ?? created_at_pinterest ?? createdAt ?? params.created_at,
    currentDate: curD
  })) {
    return 0;
  }

  const velocity = Math.round((rawDelta / daysElapsed) * 100) / 100;
  if (!Number.isFinite(velocity) || velocity <= 0) {
    return 0;
  }
  return Math.min(velocity, capNum);
}

/**
 * Calculates time-normalized daily repin velocity between two snapshot dates:
 * MAX(0, (curr_repins - prev_repins) / days_diff)
 * Enforces UTC midnight normalization, 10,000,001 ceiling suppression on both endpoints,
 * and canonical repin hydration jump guards (passing `currentDate` for exact age evaluation).
 */
export function calculateDailyRepinVelocity(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new TypeError(
      '[calculateDailyRepinVelocity] Positional arguments are forbidden. Expected options object: { currentRepins, baselineRepins, currentDate, baselineDate, maxCap }'
    );
  }

  const {
    currentRepins,
    baselineRepins,
    currentSaves = null,
    baselineSaves = null,
    currentDate = new Date(),
    baselineDate = null,
    maxCap = PINTEREST_SAVE_CEILING_CAP,
    prevIsHydrated = undefined,
    baselineIsHydrated = undefined,
    pinAgeDays = undefined,
    pinCreatedAt = undefined,
    createdAt = undefined,
    created_at_pinterest = undefined
  } = params;

  const curRepinsNum = parseNullableFiniteNumber(currentRepins);
  const baseRepinsNum = parseNullableFiniteNumber(baselineRepins);
  const curSavesNum = parseNullableFiniteNumber(currentSaves);
  const baseSavesNum = parseNullableFiniteNumber(baselineSaves);
  const capNum = Number.isFinite(Number(maxCap)) && Number(maxCap) > 0 ? Number(maxCap) : PINTEREST_SAVE_CEILING_CAP;

  if (curRepinsNum === null || baseRepinsNum === null || !baselineDate) return 0;

  const curD = currentDate instanceof Date ? currentDate : new Date(currentDate);
  const baseD = baselineDate instanceof Date ? baselineDate : new Date(baselineDate);
  if (isNaN(curD.getTime()) || isNaN(baseD.getTime())) return 0;

  const curUtcMidnight = Date.UTC(curD.getUTCFullYear(), curD.getUTCMonth(), curD.getUTCDate());
  const baseUtcMidnight = Date.UTC(baseD.getUTCFullYear(), baseD.getUTCMonth(), baseD.getUTCDate());
  const msDiff = curUtcMidnight - baseUtcMidnight;
  if (msDiff < 0) return 0;

  const rawUtcElapsedDays = Math.round(msDiff / 86400000);
  const daysElapsed = Math.max(1, rawUtcElapsedDays);

  if (curRepinsNum >= PINTEREST_METRIC_CEILING || baseRepinsNum >= PINTEREST_METRIC_CEILING) return 0;

  const rawDelta = Math.max(0, curRepinsNum - baseRepinsNum);
  if (rawDelta === 0) return 0;

  const resolvedPrevHydrated = prevIsHydrated ?? baselineIsHydrated;
  const prevSnap = {
    repin_count: baseRepinsNum,
    save_count: baseSavesNum,
    is_hydrated: resolvedPrevHydrated,
    snapshot_date: baseD.toISOString().slice(0, 10)
  };
  const currSnap = {
    repin_count: curRepinsNum,
    save_count: curSavesNum,
    snapshot_date: curD.toISOString().slice(0, 10)
  };
  if (isRepinHydrationJump(prevSnap, currSnap, {
    prevIsHydrated: resolvedPrevHydrated,
    elapsedDays: rawUtcElapsedDays,
    pinAgeDays: pinAgeDays ?? params.pin_age_days ?? params.ageDays ?? params.age_days,
    pinCreatedAt: pinCreatedAt ?? created_at_pinterest ?? createdAt ?? params.created_at,
    currentDate: curD
  })) {
    return 0;
  }

  if (!(baseRepinsNum > 0 || (baseRepinsNum === 0 && resolvedPrevHydrated === true))) return 0;

  const velocity = Math.round((rawDelta / daysElapsed) * 100) / 100;
  if (!Number.isFinite(velocity) || velocity <= 0) return 0;
  return Math.min(velocity, capNum);
}
