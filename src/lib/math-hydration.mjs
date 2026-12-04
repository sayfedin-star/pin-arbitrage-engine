/**
 * Anti-Hydration Jump & Baseline Transition Rules
 * [INVARIANT: ANTI-HYDRATION-SPIKE]
 */

export function parseNullableFiniteNumber(val) {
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
 * Multi-stage hydration jump detector for trajectory snapshots.
 * Canonical alias mapped directly to detectHydrationJump SSOT.
 */
export const isMultiStageHydrationJump = detectHydrationJump;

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
