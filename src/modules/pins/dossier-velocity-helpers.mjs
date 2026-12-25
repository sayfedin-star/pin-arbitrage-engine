/**
 * src/modules/pins/dossier-velocity-helpers.mjs
 *
 * Extracted daily series aggregation, 24h velocity ceiling/hydration-jump gating,
 * and rolling-window gain computation for `src/modules/pins/dossier-builder-helpers.mjs`.
 */

import {
  parseNullableFiniteNumber,
  isMultiStageHydrationJump,
  isRepinHydrationJump
} from '../../lib/math-hydration.mjs';

const PINTEREST_CEILING_VALUE = 10000001;
const DAILY_VELOCITY_CAP = 25000;

export function diffUtcDaysStr(laterIso, earlierIso) {
  const t1 = Date.parse(`${laterIso}T00:00:00Z`);
  const t0 = Date.parse(`${earlierIso}T00:00:00Z`);
  if (!Number.isFinite(t1) || !Number.isFinite(t0)) return 0;
  return Math.max(0, Math.round((t1 - t0) / 86400000));
}

export function buildPostAnchorDailySeries(dailyRows) {
  const byDay = new Map();
  for (const row of (Array.isArray(dailyRows) ? dailyRows : [])) {
    const dStr = String(row?.snapshot_date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dStr)) continue;
    const saves = parseNullableFiniteNumber(row?.save_count);
    const repins = parseNullableFiniteNumber(row?.repin_count);
    const hydrated = typeof row?.is_hydrated === 'boolean' ? row.is_hydrated : undefined;
    const prev = byDay.get(dStr);
    if (!prev) {
      byDay.set(dStr, {
        snapshot_date: dStr,
        save_count: saves,
        repin_count: repins,
        is_hydrated: hydrated,
        created_at_pinterest: row?.created_at_pinterest ?? null
      });
    } else {
      if (hydrated === true || prev.is_hydrated === true) prev.is_hydrated = true;
      else if (hydrated === false && prev.is_hydrated === undefined) prev.is_hydrated = false;
      if (saves !== null && (prev.save_count === null || saves > prev.save_count)) prev.save_count = saves;
      if (repins !== null && (prev.repin_count === null || repins > prev.repin_count)) prev.repin_count = repins;
      if (!prev.created_at_pinterest && row?.created_at_pinterest) prev.created_at_pinterest = row.created_at_pinterest;
    }
  }
  return Array.from(byDay.values()).sort((a, b) => b.snapshot_date.localeCompare(a.snapshot_date));
}

export function compute24hSaveAndRepinVelocities({
  saveDaysDesc,
  repinDaysDesc,
  creativeSaves,
  creativeRepins,
  pinCreatedAt,
  isSaveStale24h = false,
  isRepinStale24h = false,
  isTrajectoryStale24h = false
}) {
  let resolvedDailySaveVelocity = null;
  let resolvedDeltaSaves24h = null;
  let resolvedDailyRepinVelocity = null;
  let resolvedDeltaRepins24h = null;
  const saveStale = Boolean(isSaveStale24h || isTrajectoryStale24h);
  const repinStale = Boolean(isRepinStale24h || isTrajectoryStale24h);

  if (saveDaysDesc.length >= 2) {
    const cur = saveDaysDesc[0];
    const prev = saveDaysDesc[1];
    const elapsed = Math.max(1, diffUtcDaysStr(cur.snapshot_date, prev.snapshot_date));
    const isCeil = cur.save_count >= PINTEREST_CEILING_VALUE
      || prev.save_count >= PINTEREST_CEILING_VALUE
      || (creativeSaves !== null && creativeSaves >= PINTEREST_CEILING_VALUE);
    const isJump = isMultiStageHydrationJump(prev, cur, {
      prevIsHydrated: prev.is_hydrated,
      elapsedDays: elapsed,
      pinCreatedAt,
      currentDate: cur.snapshot_date
    });
    if (saveStale) {
      resolvedDailySaveVelocity = null;
      resolvedDeltaSaves24h = null;
    } else if (isCeil || isJump) {
      resolvedDailySaveVelocity = 0;
      resolvedDeltaSaves24h = 0;
    } else {
      const perDay = Math.max(0, cur.save_count - prev.save_count) / elapsed;
      resolvedDailySaveVelocity = Math.min(DAILY_VELOCITY_CAP, Math.round(perDay * 100) / 100);
      resolvedDeltaSaves24h = Math.min(DAILY_VELOCITY_CAP, Math.round(perDay));
    }
  }

  if (repinDaysDesc.length >= 2) {
    const cur = repinDaysDesc[0];
    const prev = repinDaysDesc[1];
    const elapsed = Math.max(1, diffUtcDaysStr(cur.snapshot_date, prev.snapshot_date));
    const isCeil = cur.repin_count >= PINTEREST_CEILING_VALUE
      || prev.repin_count >= PINTEREST_CEILING_VALUE
      || (creativeRepins !== null && creativeRepins >= PINTEREST_CEILING_VALUE);
    const repinJump = (prev.save_count === null || cur.save_count === null)
      ? isRepinHydrationJump(prev.repin_count, cur.repin_count, { prevIsHydrated: prev.is_hydrated })
      : isRepinHydrationJump(prev, cur, {
          prevIsHydrated: prev.is_hydrated,
          elapsedDays: elapsed,
          pinCreatedAt,
          currentDate: cur.snapshot_date
        });
    if (repinStale) {
      resolvedDailyRepinVelocity = null;
      resolvedDeltaRepins24h = null;
    } else if (isCeil || repinJump) {
      resolvedDailyRepinVelocity = 0;
      resolvedDeltaRepins24h = 0;
    } else {
      const perDay = Math.max(0, cur.repin_count - prev.repin_count) / elapsed;
      resolvedDailyRepinVelocity = Math.min(DAILY_VELOCITY_CAP, Math.round(perDay * 100) / 100);
      resolvedDeltaRepins24h = Math.min(DAILY_VELOCITY_CAP, Math.round(perDay));
    }
  }

  return {
    resolvedDailySaveVelocity,
    resolvedDeltaSaves24h,
    resolvedDailyRepinVelocity,
    resolvedDeltaRepins24h
  };
}

export function computeSaveWindowGain(windowDays, {
  isTombstoned,
  isDay1Baseline,
  saveDaysDesc,
  wsElapsedDays,
  creativeSaves,
  pinCreatedAt
}) {
  if (isTombstoned || isDay1Baseline || saveDaysDesc.length < 2) return null;
  if (wsElapsedDays !== null && wsElapsedDays < windowDays) return null;
  const latest = saveDaysDesc[0];
  let baseIdx = -1;
  for (let i = 1; i < saveDaysDesc.length; i++) {
    if (diffUtcDaysStr(latest.snapshot_date, saveDaysDesc[i].snapshot_date) >= windowDays) {
      baseIdx = i;
      break;
    }
  }
  if (baseIdx < 0) return null;
  const base = saveDaysDesc[baseIdx];
  if (
    (creativeSaves !== null && creativeSaves >= PINTEREST_CEILING_VALUE) ||
    latest.save_count >= PINTEREST_CEILING_VALUE ||
    base.save_count >= PINTEREST_CEILING_VALUE
  ) {
    return 0;
  }
  for (let k = baseIdx; k > 0; k--) {
    const stepPrev = saveDaysDesc[k];
    const stepCurr = saveDaysDesc[k - 1];
    if (stepPrev.save_count >= PINTEREST_CEILING_VALUE || stepCurr.save_count >= PINTEREST_CEILING_VALUE) {
      return 0;
    }
    const stepElapsed = Math.max(1, diffUtcDaysStr(stepCurr.snapshot_date, stepPrev.snapshot_date));
    if (isMultiStageHydrationJump(stepPrev, stepCurr, {
      prevIsHydrated: stepPrev.is_hydrated,
      elapsedDays: stepElapsed,
      pinCreatedAt,
      currentDate: stepCurr.snapshot_date
    })) {
      return 0;
    }
  }
  return Math.max(0, latest.save_count - base.save_count);
}
