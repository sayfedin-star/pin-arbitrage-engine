/**
 * Velocity & Anscombe Inflection Scoring
 */

import { parseNullableFiniteNumber, detectHydrationJump } from './math-hydration.mjs';

const PINTEREST_CEILING_VALUE = 10000001;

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
    maxCap = 25000,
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
  const capNum = Number.isFinite(Number(maxCap)) && Number(maxCap) > 0 ? Number(maxCap) : 25000;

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
  if (curSavesNum >= PINTEREST_CEILING_VALUE || baseSavesNum >= PINTEREST_CEILING_VALUE) {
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
 * Computes the Anscombe Inflection Score for a pin.
 * Applies the Anscombe variance-stabilizing transformation A(x) = 2 * sqrt(x + 3/8)
 * to stabilize Poisson variance across low-count and high-count pin metric distributions,
 * measuring the statistical significance of velocity inflection.
 */
function _computeVelocityTelemetry(pinOrCurrentVel, maybeGains7dOrPriorVel = null, maybeOptions = {}) {
  let currentVel = 0;
  let baseVel = 0;
  let repinVel = 0;
  let commentVel = 0;
  let ageDays = 0;
  let kappa = 5;
  let baselineDays = 6;

  if (typeof pinOrCurrentVel === 'number') {
    currentVel = Math.max(0, pinOrCurrentVel);
    const opts = (maybeOptions && typeof maybeOptions === 'object') ? maybeOptions : {};
    kappa = Math.max(1, Number(opts.kappa ?? 5));
    baselineDays = Math.max(1, Number(opts.baselineDays ?? 6));
    repinVel = Math.max(0, Number(opts.repinVelocity ?? opts.daily_repin_velocity ?? 0));
    commentVel = Math.max(0, Number(opts.commentVelocity ?? opts.comments ?? 0));
    if (opts.ageDays !== undefined) {
      ageDays = opts.ageDays != null ? Math.max(0, Number(opts.ageDays)) : 0;
    } else if (opts.createdAt || opts.created_at_pinterest) {
      const ms = new Date(opts.createdAt || opts.created_at_pinterest).getTime();
      if (Number.isFinite(ms) && ms > 0) ageDays = Math.max(0, (Date.now() - ms) / 86400000);
    }
    if (opts.baselineVelocity != null) {
      baseVel = Math.max(0, Number(opts.baselineVelocity));
    } else if (maybeGains7dOrPriorVel != null && Number.isFinite(Number(maybeGains7dOrPriorVel))) {
      const g = Number(maybeGains7dOrPriorVel);
      baseVel = opts.isGains7d ? Math.max(0, g / 7) : Math.max(0, g);
    }
  } else if (pinOrCurrentVel && typeof pinOrCurrentVel === 'object') {
    const p = pinOrCurrentVel;
    const opts = (maybeOptions && typeof maybeOptions === 'object') ? maybeOptions : {};
    currentVel = Math.max(0, Number(opts.currentVelocity ?? p.daily_save_velocity ?? p.velocity ?? p.currentVelocity ?? 0));
    kappa = Math.max(1, Number(opts.kappa ?? p.kappa ?? 5));
    baselineDays = Math.max(1, Number(opts.baselineDays ?? p.baselineDays ?? 6));
    if (opts.baselineVelocity != null) {
      baseVel = Math.max(0, Number(opts.baselineVelocity));
    } else if (p.baselineVelocity != null) {
      baseVel = Math.max(0, Number(p.baselineVelocity));
    } else if (p.priorVelocity != null) {
      baseVel = Math.max(0, Number(p.priorVelocity));
    } else if (p.gains_7d != null && Number(p.gains_7d) > 0) {
      baseVel = Math.max(0, Number(p.gains_7d) / 7);
    } else if (p.gains_5d != null && Number(p.gains_5d) > 0) {
      baseVel = Math.max(0, Number(p.gains_5d) / 5);
    }
    repinVel = Math.max(0, Number(p.daily_repin_velocity ?? p.repinVelocity ?? p.delta_repins_24h ?? 0));
    commentVel = Math.max(0, Number(p.comment_count ?? p.comments ?? p.commentVelocity ?? 0));
    const precomputedAge = opts.ageDays !== undefined
      ? opts.ageDays
      : (p.pin_age_days !== undefined
          ? p.pin_age_days
          : (p.pinAgeDays !== undefined ? p.pinAgeDays : p.age_days));
    if (precomputedAge !== undefined) {
      ageDays = precomputedAge != null ? Math.max(0, Number(precomputedAge)) : 0;
    } else if (p.created_at_pinterest || p.created_at || p.createdAt) {
      const ms = new Date(p.created_at_pinterest || p.created_at || p.createdAt).getTime();
      if (Number.isFinite(ms) && ms > 0) ageDays = Math.max(0, (Date.now() - ms) / 86400000);
    }
  } else {
    return { anscombe_z_gain: 0, repin_lead_score: 0, acceleration_score: 0, breakout_score: 0 };
  }

  const smoothedBase = Math.max(0, (baseVel * baselineDays + kappa) / (baselineDays + 1));
  const anscombeCurr = 2 * Math.sqrt(currentVel + 0.375);
  const anscombeBase = 2 * Math.sqrt(smoothedBase + 0.375);
  const rawAcceleration = anscombeCurr - anscombeBase;

  const repinLeadRaw = Math.min(2.0, (repinVel * 1.5 + commentVel * 2.0) / Math.max(1, currentVel + 1));
  const leadBoost = 1.0 + repinLeadRaw;
  const ageDecay = 1.0 / Math.sqrt(1.0 + (ageDays / 180.0));
  const finalAcceleration = rawAcceleration * leadBoost * ageDecay;

  const acceleration_score = Number.isFinite(finalAcceleration) ? Math.round(finalAcceleration * 100) / 100 : 0;
  const anscombe_z_gain = Number.isFinite(rawAcceleration) ? Math.round(rawAcceleration * 100) / 100 : 0;
  const repin_lead_score = Number.isFinite(repinLeadRaw) ? Math.round(repinLeadRaw * 100) / 100 : 0;
  const breakout_score = Math.min(100, Math.max(0, Math.round(
    (Math.max(0, anscombe_z_gain) * 12) + (repin_lead_score * 15) + (Math.max(0, acceleration_score) * 10)
  )));

  return { anscombe_z_gain, repin_lead_score, acceleration_score, breakout_score };
}

/**
 * Computes Anscombe-transformed velocity inflection telemetry object for a pin.
 */
export function computeAnscombeInflectionScore(pin, options = {}) {
  if (!pin || typeof pin !== 'object') {
    return { anscombe_z_gain: 0, repin_lead_score: 0, acceleration_score: 0, breakout_score: 0 };
  }
  return _computeVelocityTelemetry(pin, null, options);
}
