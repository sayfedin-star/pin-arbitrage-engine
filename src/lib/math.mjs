/**
 * Mathematical & Algorithmic Telemetry Utilities
 * Single Source of Truth (SSOT) for Pin Arbitrage Engine (PAE)
 */

function parseNullableFiniteNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function resolvePinAgeDays(pinAgeDays, pinCreatedAt, referenceDate = null) {
  const direct = parseNullableFiniteNumber(pinAgeDays);
  if (direct !== null && direct >= 0) return direct;
  if (!pinCreatedAt) return null;
  const createdMs = pinCreatedAt instanceof Date ? pinCreatedAt.getTime() : Date.parse(String(pinCreatedAt));
  if (!Number.isFinite(createdMs)) return null;
  const refMs = referenceDate
    ? (referenceDate instanceof Date ? referenceDate.getTime() : Date.parse(String(referenceDate)))
    : NaN;
  if (Number.isFinite(refMs) && createdMs <= refMs) {
    return (refMs - createdMs) / 86400000;
  }
  const nowAge = (Date.now() - createdMs) / 86400000;
  return Number.isFinite(nowAge) && nowAge >= 0 ? nowAge : null;
}

function computeUtcElapsedDays(currentDate, baselineDate) {
  if (!currentDate || !baselineDate) return null;
  const curD = currentDate instanceof Date ? currentDate : new Date(currentDate);
  const baseD = baselineDate instanceof Date ? baselineDate : new Date(baselineDate);
  if (isNaN(curD.getTime()) || isNaN(baseD.getTime())) return null;
  const curUtcMidnight = Date.UTC(curD.getUTCFullYear(), curD.getUTCMonth(), curD.getUTCDate());
  const baseUtcMidnight = Date.UTC(baseD.getUTCFullYear(), baseD.getUTCMonth(), baseD.getUTCDate());
  return Math.round((curUtcMidnight - baseUtcMidnight) / 86400000);
}

/**
 * Evaluates the canonical 3-State anti-hydration jump invariants.
 * [INVARIANT: ANTI-HYDRATION-SPIKE]
 *
 * 3-State Rules for Zero / Unhydrated Baselines:
 * - State 1 (Unhydrated Baseline): prev.save_count === null/undefined/'' OR prev.is_hydrated === false -> curSaves >= 0 => TRUE (jump)
 * - State 2 (Hydrated Zero -> Organic Newborn Growth): prev.save_count === 0 (hydrated) -> curSaves > 0 => FALSE (organic) IFF:
 *     elapsedDays >= 1 AND curRepins < 25 AND (curSaves < 25 OR (pinAgeDays in [0, 14] AND curSaves < 50))
 * - State 3 (Delayed Lifetime Counter Spike): prev.save_count === 0 -> curSaves >= 50, OR curSaves >= 25 with age > 14/unknown, OR curRepins >= 25 => TRUE (jump)
 *
 * Positive-Baseline Multi-Stage Rules:
 * 2. prev.repin_count > 0 && prev.save_count === prev.repin_count && curr.save_count > effCurRepins * 1.35
 * 3. prev.repin_count === 0 && curr.repin_count >= 25 && curr.save_count >= prev.save_count * 2.5
 * 4. prev.save_count > 0 && (curr.save_count / prev.save_count) >= 4.0 && (curr.save_count - prev.save_count) >= 2500
 * 5. Legacy: rawDelta > 2000 when prev.save_count < 500 and (prev.save_count <= 0 or curr / prev > 20)
 *
 * Note: `save_count < repin_count` is legitimate on Pinterest (independent counters) and MUST NOT zero-lock velocity.
 *
 * @param {number|string|null} curSaves
 * @param {number|string|null} prevSaves
 * @param {number|string|null} [curRepins=0]
 * @param {number|string|null} [prevRepins=0]
 * @param {object} [options={}]
 * @returns {boolean} True if transition is a hydration jump
 */
export function evaluateCanonicalHydrationRules(curSaves, prevSaves, curRepins = 0, prevRepins = 0, options = {}) {
  const opts = (options && typeof options === 'object') ? options : {};
  const curSavesNum = parseNullableFiniteNumber(curSaves);
  if (curSavesNum === null) return false;

  const prevSavesNum = parseNullableFiniteNumber(prevSaves);
  const explicitPrevHydrated = opts.prevIsHydrated ?? opts.baselineIsHydrated ?? opts.wasDeepHydrated;

  // State 1 — Unhydrated Baseline (prev.save_count === null/undefined/'' OR prev.is_hydrated === false -> curSaves >= 0)
  if (prevSavesNum === null || explicitPrevHydrated === false) {
    return curSavesNum >= 0;
  }

  const curRepinsNum = parseNullableFiniteNumber(curRepins) ?? 0;
  const prevRepinsNum = parseNullableFiniteNumber(prevRepins) ?? 0;

  const rawDelta = Math.max(0, curSavesNum - prevSavesNum);
  if (rawDelta === 0) return false;

  // State 2 vs State 3 — Explicitly Hydrated Zero Baseline (prev.save_count <= 0 -> curSaves > 0)
  if (prevSavesNum <= 0 && curSavesNum > 0) {
    if (prevSavesNum < 0) return true;
    if (explicitPrevHydrated !== true) return true;
    const elapsedDays = parseNullableFiniteNumber(opts.elapsedDays) ?? 1;
    const pinAgeDays = resolvePinAgeDays(
      opts.pinAgeDays ?? opts.pin_age_days ?? opts.ageDays ?? opts.age_days,
      opts.pinCreatedAt ?? opts.created_at_pinterest ?? opts.createdAt ?? opts.created_at,
      opts.currentDate ?? opts.referenceDate ?? null
    );
    const isGenuineNewbornOrganic = (
      elapsedDays >= 1 &&
      curRepinsNum < 25 &&
      (
        curSavesNum < 25 ||
        (pinAgeDays !== null && pinAgeDays >= 0 && pinAgeDays <= 14 && curSavesNum < 50)
      )
    );
    return !isGenuineNewbornOrganic;
  }

  // 2. prev.repin_count > 0 && prev.save_count === prev.repin_count && curr.save_count > effCurRepins * 1.35
  const effCurRepins = curRepinsNum > 0 ? curRepinsNum : prevRepinsNum;
  if (prevRepinsNum > 0 && prevSavesNum === prevRepinsNum && curSavesNum > effCurRepins * 1.35) {
    return true;
  }

  // 3. prev.repin_count === 0 && curRepins >= 25 && curSaves >= prevSaves * 2.5
  if (prevRepinsNum === 0 && curRepinsNum >= 25 && curSavesNum >= prevSavesNum * 2.5) {
    return true;
  }

  // 4. prev.save_count > 0 && (curr.save_count / prev.save_count) >= 4.0 && (curr.save_count - prev.save_count) >= 2500
  if (prevSavesNum > 0 && (curSavesNum / prevSavesNum) >= 4.0 && (curSavesNum - prevSavesNum) >= 2500) {
    return true;
  }

  // 5. Legacy: rawDelta > 2000 when prev.save_count < 500 and (prevSaves <= 0 || (curSaves / Math.max(1, prevSaves)) > 20)
  if (rawDelta > 2000 && prevSavesNum < 500 && (prevSavesNum <= 0 || (curSavesNum / Math.max(1, prevSavesNum)) > 20)) {
    return true;
  }

  return false;
}

/**
 * Detects multi-stage hydration jumps where unhydrated or stub pin records
 * receive lifetime metric backfills, preventing astronomical velocity spikes.
 * [INVARIANT: ANTI-HYDRATION-SPIKE]
 *
 * @param {object|number} params - Options object, prev snapshot, or current saves count
 * @param {number|object|null} [maybePrevSaves=undefined]
 * @param {number|object} [maybeCurRepins=0]
 * @param {number} [maybePrevRepins=0]
 * @param {object} [maybeOptions={}]
 * @returns {boolean} True if the transition represents a hydration jump
 */
export function detectHydrationJump(params, maybePrevSaves = undefined, maybeCurRepins = 0, maybePrevRepins = 0, maybeOptions = {}) {
  let curSaves = null;
  let prevSaves = null;
  let curRepins = 0;
  let prevRepins = 0;
  let opts = {};

  if (typeof params === 'number') {
    curSaves = params;
    prevSaves = parseNullableFiniteNumber(maybePrevSaves);
    curRepins = parseNullableFiniteNumber(maybeCurRepins) ?? 0;
    prevRepins = parseNullableFiniteNumber(maybePrevRepins) ?? 0;
    opts = (maybeOptions && typeof maybeOptions === 'object') ? maybeOptions : {};
  } else if (params && typeof params === 'object') {
    if (maybePrevSaves && typeof maybePrevSaves === 'object') {
      const prev = params;
      const curr = maybePrevSaves;
      const extraOpts = (maybeCurRepins && typeof maybeCurRepins === 'object') ? maybeCurRepins : {};
      prevSaves = parseNullableFiniteNumber(prev.save_count ?? prev.saves ?? prev.baselineSaves ?? prev.prev_saves);
      curSaves = parseNullableFiniteNumber(curr.save_count ?? curr.saves ?? curr.currentSaves ?? curr.cur_saves);
      prevRepins = parseNullableFiniteNumber(prev.repin_count ?? prev.repins ?? prev.baselineRepins ?? prev.prev_repins) ?? 0;
      curRepins = parseNullableFiniteNumber(curr.repin_count ?? curr.repins ?? curr.currentRepins ?? curr.cur_repins) ?? 0;
      const curDate = extraOpts.currentDate ?? curr.snapshot_date ?? curr.recorded_date ?? null;
      const baseDate = extraOpts.baselineDate ?? prev.snapshot_date ?? prev.recorded_date ?? null;
      const computedElapsed = extraOpts.elapsedDays !== undefined ? extraOpts.elapsedDays : computeUtcElapsedDays(curDate, baseDate);
      opts = {
        prevIsHydrated: extraOpts.prevIsHydrated ?? extraOpts.baselineIsHydrated ?? extraOpts.wasDeepHydrated ?? prev.is_hydrated ?? prev.isHydrated ?? prev.wasDeepHydrated,
        elapsedDays: computedElapsed !== null ? computedElapsed : undefined,
        pinAgeDays: extraOpts.pinAgeDays ?? extraOpts.pin_age_days ?? curr.pin_age_days ?? curr.pinAgeDays ?? prev.pin_age_days ?? prev.pinAgeDays,
        pinCreatedAt: extraOpts.pinCreatedAt ?? extraOpts.created_at_pinterest ?? curr.created_at_pinterest ?? curr.created_at ?? prev.created_at_pinterest ?? prev.created_at,
        currentDate: curDate ?? undefined
      };
    } else if (params.prev !== undefined || params.curr !== undefined) {
      const prev = params.prev;
      const curr = params.curr;
      prevSaves = typeof prev === 'number'
        ? prev
        : (prev && typeof prev === 'object' ? parseNullableFiniteNumber(prev.save_count ?? prev.saves ?? prev.baselineSaves ?? prev.prev_saves) : null);
      curSaves = typeof curr === 'number'
        ? curr
        : (curr && typeof curr === 'object' ? parseNullableFiniteNumber(curr.save_count ?? curr.saves ?? curr.currentSaves ?? curr.cur_saves) : null);
      prevRepins = (prev && typeof prev === 'object')
        ? (parseNullableFiniteNumber(prev.repin_count ?? prev.repins ?? prev.baselineRepins ?? prev.prev_repins) ?? 0)
        : 0;
      curRepins = (curr && typeof curr === 'object')
        ? (parseNullableFiniteNumber(curr.repin_count ?? curr.repins ?? curr.currentRepins ?? curr.cur_repins) ?? 0)
        : 0;
      const curDate = params.currentDate ?? curr?.snapshot_date ?? curr?.recorded_date ?? null;
      const baseDate = params.baselineDate ?? prev?.snapshot_date ?? prev?.recorded_date ?? null;
      const computedElapsed = params.elapsedDays !== undefined ? params.elapsedDays : computeUtcElapsedDays(curDate, baseDate);
      opts = {
        prevIsHydrated: params.prevIsHydrated ?? params.baselineIsHydrated ?? params.wasDeepHydrated
          ?? (prev && typeof prev === 'object' ? (prev.is_hydrated ?? prev.isHydrated ?? prev.wasDeepHydrated) : undefined),
        elapsedDays: computedElapsed !== null ? computedElapsed : undefined,
        pinAgeDays: params.pinAgeDays ?? params.pin_age_days ?? curr?.pin_age_days ?? curr?.pinAgeDays ?? prev?.pin_age_days ?? prev?.pinAgeDays,
        pinCreatedAt: params.pinCreatedAt ?? params.created_at_pinterest ?? curr?.created_at_pinterest ?? curr?.created_at ?? prev?.created_at_pinterest ?? prev?.created_at,
        currentDate: curDate ?? undefined
      };
    } else {
      curSaves = parseNullableFiniteNumber(params.currentSaves ?? params.save_count ?? params.curr_saves ?? params.currSaves);
      prevSaves = parseNullableFiniteNumber(params.baselineSaves ?? params.prev_saves ?? params.prevSaves ?? params.base_saves);
      curRepins = parseNullableFiniteNumber(params.currentRepins ?? params.repin_count ?? params.curr_repins ?? params.curRepins) ?? 0;
      prevRepins = parseNullableFiniteNumber(params.baselineRepins ?? params.prev_repins ?? params.prevRepins ?? params.base_repins) ?? 0;
      const computedElapsed = params.elapsedDays !== undefined
        ? params.elapsedDays
        : computeUtcElapsedDays(params.currentDate, params.baselineDate);
      opts = {
        prevIsHydrated: params.prevIsHydrated ?? params.baselineIsHydrated ?? params.wasDeepHydrated ?? params.prev_is_hydrated ?? params.baseline_is_hydrated,
        elapsedDays: computedElapsed !== null ? computedElapsed : undefined,
        pinAgeDays: params.pinAgeDays ?? params.pin_age_days ?? params.ageDays ?? params.age_days,
        pinCreatedAt: params.pinCreatedAt ?? params.created_at_pinterest ?? params.createdAt ?? params.created_at,
        currentDate: params.currentDate ?? undefined
      };
    }
  } else {
    return false;
  }

  return evaluateCanonicalHydrationRules(curSaves, prevSaves, curRepins, prevRepins, opts);
}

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
 * @param {boolean} [params.wasDeepHydrated] - Legacy alias for prevIsHydrated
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
    wasDeepHydrated = undefined,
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

  const rawDelta = Math.max(0, curSavesNum - baseSavesNum);
  if (rawDelta === 0) {
    return 0;
  }

  const resolvedPrevHydrated = prevIsHydrated ?? baselineIsHydrated ?? wasDeepHydrated;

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
 * Multi-stage hydration jump detector for trajectory snapshots.
 * Canonical alias mapped directly to detectHydrationJump SSOT.
 */
export const isMultiStageHydrationJump = detectHydrationJump;

/**
 * Computes the Anscombe Inflection Score for a pin.
 * Applies the Anscombe variance-stabilizing transformation A(x) = 2 * sqrt(x + 3/8)
 * to stabilize Poisson variance across low-count and high-count pin metric distributions,
 * measuring the statistical significance of velocity inflection.
 *
 * @param {object|number} pin - Pin record or current velocity number
 * @param {object} [options={}] - Optional tuning parameters
 * @returns {number} Anscombe inflection score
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

/**
 * Computes unified Cross-Pillar Conviction Score (0-100) across:
 * 1. P2P Graph Resonance (seed overlap, pixie multihit, coupling_rho)
 * 2. SERP Dominance (active SERP ranking and keyword footprint)
 * 3. Velocity & Viral Momentum
 * 4. Domain Authority & Arbitrage Eligibility
 *
 * @param {object} params
 * @returns {object} { conviction_score, pillar_convergence_count, convergence_tier, p2p_factor, velocity_factor, serp_factor, age_factor }
 */
export function computeCrossPillarConvictionScore(params = {}) {
  if (!params || typeof params !== 'object') {
    return {
      conviction_score: 0,
      pillar_convergence_count: 0,
      convergence_tier: 'UNCONVERGED',
      p2p_factor: 0,
      velocity_factor: 0,
      serp_factor: 0,
      age_factor: 0
    };
  }

  const safeNonNeg = (val) => {
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const seedOverlap = safeNonNeg(params.seed_overlap_count ?? params.seedOverlapCount ?? params.seedOverlap ?? params.overlap ?? 0);
  const multihit = safeNonNeg(params.pixie_multihit_score ?? params.pixieScore ?? params.multihitScore ?? params.multihit ?? 0);
  const couplingRho = safeNonNeg(params.coupling_rho ?? params.couplingRho ?? 0);
  const velocity = safeNonNeg(params.daily_save_velocity ?? params.dailyVelocity ?? params.daily_velocity ?? params.velocity ?? 0);
  const saves = safeNonNeg(params.save_count ?? params.total_saves ?? params.saves ?? 0);
  const serpRank = params.rank_position ?? params.serpRank ?? params.rank ?? null;
  const serpKeywords = safeNonNeg(params.serp_keywords_count ?? params.serpKeywordsCount ?? params.serpCount ?? params.keywords_count ?? 0);
  const isSerpRanked = Boolean(params.isSerpRanked ?? params.is_serp_ranked ?? ((serpRank != null && Number.isFinite(Number(serpRank)) && Number(serpRank) > 0 && Number(serpRank) <= 50) || serpKeywords > 0));
  const isCompetitor = Boolean(params.is_competitor ?? params.isCompetitor ?? params.competitor_id ?? params.creator_username ?? params.account_username);
  const domain = String(params.domain ?? params.clean_domain ?? '').trim();
  const rawAge = params.domain_age_days ?? params.domainAgeDays;
  const parsedAge = rawAge != null ? Number(rawAge) : NaN;
  const domainAgeDays = Number.isFinite(parsedAge) ? parsedAge : null;
  const arbitrageScore = safeNonNeg(params.arbitrage_score ?? params.arbitrageScore ?? 0);
  const isProduct = Boolean(params.is_product ?? params.isProduct);

  let pillars = 0;
  if (seedOverlap >= 1 || multihit > 0 || couplingRho > 0) pillars++;
  if (isSerpRanked) pillars++;
  if (isCompetitor || velocity >= 2.0 || saves >= 1000) pillars++;
  if ((domain && domain !== 'uploaded by user' && domain.includes('.')) || (domainAgeDays != null && domainAgeDays > 0 && domainAgeDays <= 1095) || arbitrageScore > 0) pillars++;

  const p2pFactor = (seedOverlap > 0 || multihit > 0 || couplingRho > 0)
    ? Math.min(35, Math.log2(Math.max(1, seedOverlap) + 1) * 15 + (couplingRho * 10) + (multihit > 100 ? 5 : 0))
    : 0;
  const velocityFactor = Math.min(25, Math.log1p(velocity) * 6 + (saves > 1000 ? Math.log10(saves) * 1.5 : 0));

  let serpFactor = 0;
  if (isSerpRanked) {
    const rank = serpRank != null && Number(serpRank) > 0 ? Number(serpRank) : 50;
    const rankBonus = rank <= 3 ? 15 : (rank <= 10 ? 10 : 5);
    const kwBonus = Math.min(10, Math.max(1, serpKeywords) * 2);
    serpFactor = rankBonus + kwBonus;
  }

  let ageFactor = 0;
  if (domainAgeDays != null && domainAgeDays > 0) {
    if (domainAgeDays <= 365) ageFactor = 15;
    else if (domainAgeDays <= 730) ageFactor = 10;
    else if (domainAgeDays <= 1095) ageFactor = 5;
  } else if (arbitrageScore > 0) {
    ageFactor = Math.min(15, arbitrageScore * 0.15);
  }

  const productMultiplier = isProduct ? 0.5 : 1.0;
  const rawScore = (p2pFactor + velocityFactor + serpFactor + ageFactor) * productMultiplier;
  const conviction_score = Number(Math.min(100, Math.max(0, rawScore)).toFixed(1));

  let convergence_tier = 'UNCONVERGED';
  if (pillars >= 3 && conviction_score >= 70) {
    convergence_tier = 'HIGH_CONVICTION_QUAD_PILLAR';
  } else if (pillars >= 2 && conviction_score >= 45) {
    convergence_tier = 'CONVERGENT_DUAL_PILLAR';
  } else if (pillars >= 1 && conviction_score >= 20) {
    convergence_tier = 'EMERGING_SINGLE_PILLAR';
  }

  return {
    conviction_score,
    pillar_convergence_count: pillars,
    convergence_tier,
    p2p_factor: Number(p2pFactor.toFixed(1)),
    velocity_factor: Number(velocityFactor.toFixed(1)),
    serp_factor: Number(serpFactor.toFixed(1)),
    age_factor: Number(ageFactor.toFixed(1))
  };
}

/**
 * Hydration jump detector specifically for repin telemetry.
 * - Unhydrated baseline (`prev.repin_count === null` or `prev.is_hydrated === false`) -> `curRepins >= 0` is a jump.
 * - Hydrated `0` baseline -> allows `curRepins < 25` organic newborn repin growth, flags `>= 25` as a jump.
 * - Positive baseline -> flags skeleton-to-lifetime jumps where repins spike >= 4x (or <100 -> >=500) while saves stay flat.
 */
export function isRepinHydrationJump(prev, curr, options = {}) {
  if (curr === null || curr === undefined) return false;
  const opts = (options && typeof options === 'object') ? options : {};
  const isObjPair = Boolean(prev && typeof prev === 'object' && typeof curr === 'object');

  const cRepins = typeof curr === 'number'
    ? parseNullableFiniteNumber(curr)
    : parseNullableFiniteNumber(curr.repin_count ?? curr.repins ?? curr.currentRepins ?? curr.cur_repins);
  if (cRepins === null) return false;

  const pRepins = (prev === null || prev === undefined)
    ? null
    : (typeof prev === 'number'
      ? parseNullableFiniteNumber(prev)
      : parseNullableFiniteNumber(prev.repin_count ?? prev.repins ?? prev.baselineRepins ?? prev.prev_repins));

  const explicitPrevHydrated = opts.prevIsHydrated ?? opts.baselineIsHydrated ?? opts.wasDeepHydrated
    ?? (prev && typeof prev === 'object' ? (prev.is_hydrated ?? prev.isHydrated ?? prev.wasDeepHydrated) : undefined);

  const pSavesObj = isObjPair
    ? parseNullableFiniteNumber(prev.save_count ?? prev.saves ?? prev.baselineSaves ?? prev.prev_saves)
    : null;

  // State 1: Unhydrated repin baseline (prev.repin_count === null, prev.is_hydrated === false,
  // or object-pair zero/null baseline without explicit prev.is_hydrated === true)
  if (
    pRepins === null ||
    explicitPrevHydrated === false ||
    (isObjPair && (pSavesObj === null || pSavesObj <= 0) && pRepins <= 0 && explicitPrevHydrated !== true)
  ) {
    return cRepins >= 0;
  }

  // Only delegate save-hydration check for object snapshot pairs (never pass numeric repins as saves)
  if (isObjPair && isMultiStageHydrationJump(prev, curr, opts)) {
    return true;
  }

  const rawRepinDelta = Math.max(0, cRepins - pRepins);
  if (rawRepinDelta === 0) return false;

  // 1. Hydrated 0-repin baseline: allow < 25 organic growth, flag >= 25 as jump
  if (pRepins <= 0) {
    return pRepins < 0 || cRepins >= 25;
  }

  // 2. Skeleton-to-lifetime repin hydration jump (e.g., 48 -> 2248 while saves move minimally)
  const pSaves = pSavesObj ?? 0;
  const cSaves = typeof curr === 'object' ? (parseNullableFiniteNumber(curr.save_count ?? curr.saves ?? curr.currentSaves ?? curr.cur_saves) ?? 0) : 0;
  const rawSaveDelta = Math.max(0, cSaves - pSaves);
  if (pRepins > 0 && cRepins >= pRepins * 4 && rawRepinDelta >= 200 && (!isObjPair || rawSaveDelta < rawRepinDelta * 0.15)) {
    return true;
  }
  if (pRepins > 0 && pRepins < 100 && cRepins >= 500 && (!isObjPair || rawSaveDelta < rawRepinDelta * 0.25)) {
    return true;
  }

  return false;
}

/**
 * In-memory trajectory sanitizer for Pin Dossier payloads.
 * Preserves authentic historical save counts and computes clean daily save velocity:
 * MAX(0, (curr_saves - prev_saves) / days_diff)
 */
export function sanitizeDossierTrajectory(dossier) {
  if (!dossier || typeof dossier !== 'object') return dossier;
  const traj = Array.isArray(dossier.daily_trajectory)
    ? dossier.daily_trajectory
    : (Array.isArray(dossier.trajectory) ? dossier.trajectory : (Array.isArray(dossier.snapshots) ? dossier.snapshots : null));
  if (!Array.isArray(traj) || traj.length === 0) return dossier;

  const VELOCITY_CAP = 25000;
  const clampVel = (v) => {
    if (!Number.isFinite(v) || v <= 0) return 0;
    return Math.min(VELOCITY_CAP, Math.round(v * 100) / 100);
  };
  const safeFiniteNum = (v, fallback = 0) => {
    const n = parseNullableFiniteNumber(v);
    return n !== null ? n : fallback;
  };
  const snapDateStr = (entry) => String(entry?.snapshot_date || entry?.recorded_date || '').slice(0, 10);
  const dossierCreatedAt =
    dossier.created_at_pinterest ??
    dossier.creative?.created_at_pinterest ??
    dossier.created_at ??
    dossier.creative?.created_at ??
    null;
  const dossierPinAgeDays =
    dossier.pin_age_days ??
    dossier.creative?.pin_age_days ??
    dossier.age_days ??
    dossier.creative?.age_days ??
    null;

  // Pure / non-mutating clone of every trajectory entry & nested ranking_keywords
  const chrono = traj
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => ({
      ...entry,
      ...(Array.isArray(entry.ranking_keywords)
        ? { ranking_keywords: entry.ranking_keywords.map((kw) => (kw && typeof kw === 'object' ? { ...kw } : kw)) }
        : {})
    }))
    .sort((a, b) => {
      const dCmp = snapDateStr(a).localeCompare(snapDateStr(b));
      if (dCmp !== 0) return dCmp;
      const tA = String(a.recorded_at || a.updated_at || a.crawled_at || '');
      const tB = String(b.recorded_at || b.updated_at || b.crawled_at || '');
      return tA.localeCompare(tB);
    });

  if (chrono.length === 0) return dossier;

  const effectiveDossierCreatedAt =
    dossierCreatedAt ??
    chrono.find((x) => x?.created_at_pinterest || x?.created_at)?.created_at_pinterest ??
    chrono.find((x) => x?.created_at)?.created_at ??
    null;

  if (chrono[0]) {
    if (chrono[0].is_hydration_jump === undefined) {
      chrono[0].is_hydration_jump = false;
    }
    chrono[0].is_baseline = true;
    chrono[0].daily_save_velocity = 0;
    chrono[0].window_24h_velocity = 0;
    chrono[0].window_24h_delta = 0;
  }

  for (let i = 1; i < chrono.length; i++) {
    const prev = chrono[i - 1];
    const curr = chrono[i];
    curr.is_hydration_jump = false;
    curr.velocity_mode = 'normal';
    const currDayStr = snapDateStr(curr);
    const prevDayStr = snapDateStr(prev);
    const isSameDayStep = Boolean(currDayStr && prevDayStr && currDayStr === prevDayStr);
    const currMs = Date.parse(currDayStr);
    const prevMs = Date.parse(prevDayStr);
    const hasValidDates = Number.isFinite(currMs) && Number.isFinite(prevMs) && currMs >= prevMs;
    const rawStepElapsed = hasValidDates ? Math.round((currMs - prevMs) / 86400000) : 1;
    const elapsed = Math.max(1, rawStepElapsed);
    const currSaves = parseNullableFiniteNumber(curr.save_count);
    const prevSaves = parseNullableFiniteNumber(prev.save_count);
    const diff = (currSaves !== null && prevSaves !== null) ? (currSaves - prevSaves) : 0;

    let priorCalSnap = null;
    for (let j = i - 1; j >= 0; j--) {
      const candDayStr = snapDateStr(chrono[j]);
      if (candDayStr && candDayStr < currDayStr) {
        priorCalSnap = chrono[j];
        break;
      }
    }

    const pinCreatedAt = curr.created_at_pinterest ?? prev.created_at_pinterest ?? effectiveDossierCreatedAt;
    const pinAgeDays = curr.pin_age_days ?? curr.pinAgeDays ?? dossierPinAgeDays;
    const stepOpts = {
      prevIsHydrated: prev.is_hydrated,
      elapsedDays: rawStepElapsed,
      pinAgeDays,
      pinCreatedAt,
      currentDate: currDayStr || undefined
    };

    let priorCalElapsed = 1;
    let priorCalJump = false;
    if (priorCalSnap) {
      const priorCalMs = Date.parse(snapDateStr(priorCalSnap));
      priorCalElapsed = (Number.isFinite(currMs) && Number.isFinite(priorCalMs) && currMs >= priorCalMs)
        ? Math.max(1, Math.round((currMs - priorCalMs) / 86400000))
        : 1;
      priorCalJump = isMultiStageHydrationJump(priorCalSnap, curr, {
        prevIsHydrated: priorCalSnap.is_hydrated,
        elapsedDays: priorCalElapsed,
        pinAgeDays,
        pinCreatedAt: curr.created_at_pinterest ?? priorCalSnap.created_at_pinterest ?? effectiveDossierCreatedAt,
        currentDate: currDayStr || undefined
      });
    }

    const stepJump = (isSameDayStep && priorCalSnap && prevSaves === 0 && !priorCalJump)
      ? false
      : isMultiStageHydrationJump(prev, curr, stepOpts);
    const isJump = stepJump || priorCalJump;

    if (isJump) {
      curr.is_hydration_jump = true;
      curr.velocity_mode = 'hydration_jump';
      curr.step_save_delta = 0;
      curr.daily_save_velocity = 0;
      curr.window_24h_velocity = 0;
      curr.window_24h_delta = 0;
    } else {
      curr.step_save_delta = Number.isFinite(diff) ? diff : 0;
      const prevAllowsVelocity = prevSaves !== null && (
        prevSaves > 0 || (prevSaves === 0 && prev.is_hydrated === true && rawStepElapsed >= 1)
      );
      if (prevAllowsVelocity && currSaves !== null) {
        curr.daily_save_velocity = diff <= 0 ? 0 : clampVel(diff / elapsed);
      } else {
        curr.daily_save_velocity = 0;
      }

      const priorCalSaves = priorCalSnap ? parseNullableFiniteNumber(priorCalSnap.save_count) : null;
      const priorCalAllowsVelocity = Boolean(
        priorCalSnap &&
        priorCalSaves !== null &&
        (priorCalSaves > 0 || (priorCalSaves === 0 && priorCalSnap.is_hydrated === true))
      );
      if (priorCalAllowsVelocity && currSaves !== null) {
        const calDiff = Math.max(0, currSaves - priorCalSaves);
        curr.window_24h_delta = calDiff;
        curr.window_24h_velocity = clampVel(calDiff / priorCalElapsed);
        if (isSameDayStep) {
          curr.daily_save_velocity = curr.window_24h_velocity;
        }
      } else {
        curr.window_24h_delta = Math.max(0, curr.step_save_delta);
        curr.window_24h_velocity = curr.daily_save_velocity;
      }
    }
  }

  for (const day of chrono) {
    if (Array.isArray(day.ranking_keywords)) {
      for (const kw of day.ranking_keywords) {
        if (!kw || typeof kw !== 'object') continue;
        const rawRank = Number(kw.rank_position ?? kw.rank ?? kw.live_serp_rank);
        const hasPos = Number.isFinite(rawRank) && rawRank >= 1;
        if (!hasPos) {
          kw.is_displaced = true;
          const fallback = Number(kw.vault_rank || kw.last_known_rank || kw.rank || 1) || 1;
          kw.last_known_rank = fallback;
          kw.vault_rank = fallback;
          kw.rank = fallback;
          kw.live_serp_rank = null;
        } else if (kw.is_displaced) {
          kw.vault_rank = Number(kw.vault_rank || kw.last_known_rank || rawRank) || 1;
          kw.live_serp_rank = null;
        } else {
          kw.live_serp_rank = rawRank;
          kw.vault_rank = null;
          kw.rank = rawRank;
        }
      }
    }
  }

  const desc = [...chrono].reverse();
  const out = { ...dossier };
  if (Array.isArray(dossier.daily_trajectory)) out.daily_trajectory = desc;
  if (Array.isArray(dossier.trajectory)) out.trajectory = desc;
  if (Array.isArray(dossier.snapshots)) out.snapshots = desc;
  if (dossier.creative && desc[0]) {
    const nextCreative = { ...dossier.creative };
    const hasCreativeSaves = nextCreative.save_count !== null && nextCreative.save_count !== undefined && Number.isFinite(Number(nextCreative.save_count));
    const hasDescSaves = desc[0].save_count !== null && desc[0].save_count !== undefined && Number.isFinite(Number(desc[0].save_count));
    nextCreative.save_count = hasCreativeSaves
      ? Number(nextCreative.save_count)
      : (hasDescSaves ? Number(desc[0].save_count) : null);

    const trajVel = safeFiniteNum(desc[0].window_24h_velocity ?? desc[0].daily_save_velocity, 0);
    const creativeFallbackVel = safeFiniteNum(nextCreative.daily_save_velocity, 0);
    const creativeSaves = nextCreative.save_count !== null ? nextCreative.save_count : 0;
    if (nextCreative._trajectoryStale24h) {
      nextCreative.daily_save_velocity = 0;
    } else if (chrono.length === 1 && trajVel === 0 && creativeFallbackVel > 0 && (creativeSaves <= 0 || creativeFallbackVel < creativeSaves)) {
      nextCreative.daily_save_velocity = clampVel(creativeFallbackVel);
    } else {
      nextCreative.daily_save_velocity = clampVel(
        safeFiniteNum(desc[0].window_24h_velocity ?? desc[0].daily_save_velocity ?? nextCreative.daily_save_velocity, 0)
      );
    }
    out.creative = nextCreative;
  }
  return out;
}

/**
 * Computes authentic rolling save gains (5d, 7d, 10d, 15d) and daily velocity from snapshot history.
 * Enforces strict time-span gates so short-lived pins NEVER clone 1-2 day deltas into 7d/10d/15d windows:
 * - `actualSpanDays >= Math.ceil(windowDays * 0.6)` (>= 3d for 5d, >= 5d for 7d, >= 6d for 10d, >= 9d for 15d)
 * - `Math.abs(snapDaysAgo - windowDays) <= Math.ceil(windowDays * 0.4)`
 *
 * @param {Array<object>} snapshots - Ordered or unordered snapshot array (`recorded_date` or `snapshot_date`)
 * @param {Date|string|null} [refDate=null] - Optional reference date (defaults to latest snapshot date)
 * @returns {object} { daily_save_velocity, delta_saves_24h, daily_repin_velocity, delta_repins_24h, gains_5d, gains_7d, gains_10d, gains_15d }
 */
export function calculateRollingGainsFromSnapshots(snapshots, refDate = null) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    return {
      daily_save_velocity: null,
      delta_saves_24h: null,
      daily_repin_velocity: null,
      delta_repins_24h: null,
      gains_5d: null,
      gains_7d: null,
      gains_10d: null,
      gains_15d: null
    };
  }

  const byDayMap = new Map();
  for (const s of snapshots) {
    if (!s) continue;
    const rawDate = s.recorded_date ?? s.snapshot_date;
    if (!rawDate) continue;
    const dStr = rawDate instanceof Date
      ? (isNaN(rawDate.getTime()) ? '' : rawDate.toISOString().slice(0, 10))
      : String(rawDate).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dStr)) continue;
    const savesNum = (s.save_count !== null && s.save_count !== undefined && s.save_count !== '' && Number.isFinite(Number(s.save_count)))
      ? Number(s.save_count)
      : null;
    const repinsNum = (s.repin_count !== null && s.repin_count !== undefined && s.repin_count !== '' && Number.isFinite(Number(s.repin_count)))
      ? Number(s.repin_count)
      : null;
    const prev = byDayMap.get(dStr);
    if (!prev) {
      byDayMap.set(dStr, { ...s, snapshot_date: dStr, save_count: savesNum, repin_count: repinsNum });
    } else {
      const mergedHydrated = (s.is_hydrated === true || prev.is_hydrated === true)
        ? true
        : ((s.is_hydrated === false || prev.is_hydrated === false) ? false : undefined);
      const mergedCreatedAt = (s.created_at_pinterest || null)
        ?? (prev.created_at_pinterest || null)
        ?? (s.created_at || null)
        ?? (prev.created_at || null);
      const mergedSaves = savesNum !== null
        ? (prev.save_count !== null ? Math.max(savesNum, prev.save_count) : savesNum)
        : prev.save_count;
      byDayMap.set(dStr, {
        ...prev,
        ...s,
        snapshot_date: dStr,
        is_hydrated: mergedHydrated,
        ...(mergedCreatedAt !== null ? { created_at_pinterest: mergedCreatedAt } : {}),
        save_count: mergedSaves,
        repin_count: repinsNum !== null
          ? (prev.repin_count !== null ? Math.max(repinsNum, prev.repin_count) : repinsNum)
          : prev.repin_count,
        daily_save_velocity: Math.max(Number(s.daily_save_velocity || 0), Number(prev.daily_save_velocity || 0))
      });
    }
  }

  const sorted = Array.from(byDayMap.values()).sort((a, b) => b.snapshot_date.localeCompare(a.snapshot_date));
  if (sorted.length < 2) {
    return {
      daily_save_velocity: null,
      delta_saves_24h: null,
      daily_repin_velocity: null,
      delta_repins_24h: 0,
      gains_5d: null,
      gains_7d: null,
      gains_10d: null,
      gains_15d: null
    };
  }

  const latest = sorted[0];
  if (latest.save_count === null) {
    return {
      daily_save_velocity: null,
      delta_saves_24h: null,
      daily_repin_velocity: null,
      delta_repins_24h: 0,
      gains_5d: null,
      gains_7d: null,
      gains_10d: null,
      gains_15d: null
    };
  }

  const oldest = sorted[sorted.length - 1];
  const currentSaves = Number(latest.save_count || 0);
  const currentRepins = latest.repin_count != null ? Number(latest.repin_count) : null;

  const pinCreatedAt =
    sorted.find((s) => s?.created_at_pinterest || s?.created_at)?.created_at_pinterest ??
    sorted.find((s) => s?.created_at)?.created_at ??
    null;
  const sharedAgeSnap = sorted.find((s) => s?.pin_age_days != null || s?.pinAgeDays != null);
  const sharedPinAgeDays = sharedAgeSnap ? (sharedAgeSnap.pin_age_days ?? sharedAgeSnap.pinAgeDays) : undefined;

  const latestDayMs = Date.parse(`${latest.snapshot_date}T00:00:00Z`);
  const oldestDayMs = Date.parse(`${oldest.snapshot_date}T00:00:00Z`);
  const actualSpanDays = Math.max(0, Math.round((latestDayMs - oldestDayMs) / 86400000));

  let anchorDayMs = latestDayMs;
  let stalenessDays = 0;
  if (refDate != null) {
    const refObj = refDate instanceof Date ? refDate : new Date(refDate);
    if (!isNaN(refObj.getTime())) {
      const refUtcMs = Date.UTC(refObj.getUTCFullYear(), refObj.getUTCMonth(), refObj.getUTCDate());
      stalenessDays = Math.max(0, Math.round((refUtcMs - latestDayMs) / 86400000));
      anchorDayMs = Math.max(refUtcMs, latestDayMs);
    }
  }

  const isFresh = refDate == null || stalenessDays <= 2;
  let daily_save_velocity = 0;
  let delta_saves_24h = 0;
  let daily_repin_velocity = 0;
  let delta_repins_24h = 0;

  if (isFresh) {
    const prior = sorted[1];
    const prevSaves = prior.save_count != null ? Number(prior.save_count) : null;
    const prevRepins = prior.repin_count != null ? Number(prior.repin_count) : null;
    const priorDayMs = Date.parse(`${prior.snapshot_date}T00:00:00Z`);
    const daysDiff = Math.max(1, Math.round((latestDayMs - priorDayMs) / 86400000));
    const stepOpts = {
      prevIsHydrated: prior.is_hydrated,
      elapsedDays: daysDiff,
      pinAgeDays: latest.pin_age_days ?? latest.pinAgeDays ?? sharedPinAgeDays,
      pinCreatedAt,
      currentDate: latest.snapshot_date
    };
    const isJump = isMultiStageHydrationJump(prior, latest, stepOpts);
    const isRepinJump = isJump || isRepinHydrationJump(prior, latest, stepOpts);

    const isPriorUnhydrated = (
      prevSaves === null ||
      prior.is_hydrated === false ||
      (prevSaves === 0 && prior.is_hydrated !== true)
    );
    const prevSavesAllowed = prevSaves !== null && (prevSaves > 0 || (prevSaves === 0 && prior.is_hydrated === true));
    if (isPriorUnhydrated) {
      daily_save_velocity = 0;
      delta_saves_24h = null;
    } else if (prevSaves > 0 && isJump) {
      daily_save_velocity = 0;
      delta_saves_24h = 0;
    } else if (prevSavesAllowed && currentSaves >= prevSaves && !isJump) {
      delta_saves_24h = Math.min(25000, Math.round((currentSaves - prevSaves) / daysDiff));
      daily_save_velocity = Math.min(25000, Math.round(((currentSaves - prevSaves) / daysDiff) * 100) / 100);
    }

    const prevRepinsAllowed = prevRepins !== null && (prevRepins > 0 || (prevRepins === 0 && prior.is_hydrated === true));
    if (isRepinJump) {
      delta_repins_24h = 0;
      daily_repin_velocity = 0;
    } else if (prevRepinsAllowed && currentRepins !== null && currentRepins >= prevRepins) {
      delta_repins_24h = Math.min(25000, Math.round((currentRepins - prevRepins) / daysDiff));
      daily_repin_velocity = Math.min(25000, Math.round(((currentRepins - prevRepins) / daysDiff) * 100) / 100);
    }
  }

  function getGainsForWindow(windowDays) {
    if (sorted.length < 2 || currentSaves <= 0) return null;
    const minSpanDays = Math.ceil(windowDays * 0.6);
    const maxToleranceDays = Math.ceil(windowDays * 0.4);
    if (actualSpanDays < minSpanDays) return null;
    if (refDate != null && stalenessDays > maxToleranceDays) return null;

    let bestSnap = null;
    let bestIdx = -1;
    let bestSnapDaysAgo = Infinity;
    let minDiff = Infinity;

    for (let i = 1; i < sorted.length; i++) {
      const s = sorted[i];
      const sTime = Date.parse(`${s.snapshot_date}T00:00:00Z`);
      if (!Number.isFinite(sTime)) continue;
      const snapDaysAgo = Math.round((anchorDayMs - sTime) / 86400000);
      const diff = Math.abs(snapDaysAgo - windowDays);
      if (diff < minDiff) {
        minDiff = diff;
        bestSnap = s;
        bestIdx = i;
        bestSnapDaysAgo = snapDaysAgo;
      }
    }

    if (!bestSnap || Math.abs(bestSnapDaysAgo - windowDays) > maxToleranceDays) {
      return null;
    }

    const baseSaves = bestSnap.save_count != null ? Number(bestSnap.save_count) : null;
    if (bestSnap.save_count == null || baseSaves === null || baseSaves < 0 || (baseSaves === 0 && bestSnap.is_hydrated !== true && currentSaves > 0)) {
      return null;
    }

    // Check every consecutive transition across the window so genuine multi-day newborn growth
    // from hydrated 0 yields true gains while any single-step hydration spike returns 0.
    for (let k = bestIdx; k > 0; k--) {
      if (isMultiStageHydrationJump(sorted[k], sorted[k - 1], {
        prevIsHydrated: sorted[k].is_hydrated,
        pinCreatedAt,
        pinAgeDays: sorted[k - 1]?.pin_age_days ?? sorted[k - 1]?.pinAgeDays ?? sharedPinAgeDays,
        currentDate: sorted[k - 1]?.snapshot_date
      })) {
        return 0;
      }
    }

    return Math.max(0, currentSaves - baseSaves);
  }

  return {
    daily_save_velocity,
    delta_saves_24h,
    daily_repin_velocity,
    delta_repins_24h,
    gains_5d: getGainsForWindow(5),
    gains_7d: getGainsForWindow(7),
    gains_10d: getGainsForWindow(10),
    gains_15d: getGainsForWindow(15)
  };
}
