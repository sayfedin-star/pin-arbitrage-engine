/**
 * Rolling Multi-Day Snapshot Gains Calculator
 */

import { isMultiStageHydrationJump } from './math-hydration.mjs';
import {
  MAX_24H_VELOCITY_STALENESS_DAYS,
  MAX_7D_BASELINE_GAP_DAYS,
  MAX_7D_GAINS_STALENESS_DAYS,
  PINTEREST_METRIC_CEILING,
  PINTEREST_SAVE_CEILING_CAP,
  ROLLING_GAINS_7D_MIN_SPAN_DAYS
} from './hydration-sql.mjs';
import { calculateDailyRepinVelocity } from './math-scoring.mjs';

/**
 * Computes authentic rolling 7d save gains (`gains_7d`) and daily velocity from snapshot history.
 * Enforces strict time-span gates so short-lived pins NEVER clone <7d deltas into the 7d window:
 * - `actualSpanDays >= ROLLING_GAINS_7D_MIN_SPAN_DAYS` (`>= 7d` strict snapshot span)
 * - `Math.abs(snapDaysAgo - windowDays) <= Math.ceil(windowDays * 0.4)`
 *
 * @param {Array<object>} snapshots - Ordered or unordered snapshot array (`recorded_date` or `snapshot_date`)
 * @param {Date|string|null} [refDate=null] - Optional reference date (defaults to latest snapshot date)
 * @returns {object} { daily_save_velocity, delta_saves_24h, daily_repin_velocity, delta_repins_24h, gains_7d }
 */
export function calculateRollingGainsFromSnapshots(snapshots, refDate = null) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    return {
      daily_save_velocity: null,
      delta_saves_24h: null,
      daily_repin_velocity: null,
      delta_repins_24h: null,
      gains_7d: null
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
      delta_repins_24h: null,
      gains_7d: null
    };
  }

  const latest = sorted[0];
  if (latest.save_count === null && latest.repin_count === null) {
    return {
      daily_save_velocity: null,
      delta_saves_24h: null,
      daily_repin_velocity: null,
      delta_repins_24h: null,
      gains_7d: null
    };
  }

  const currentSaves = latest.save_count != null ? Number(latest.save_count) : null;
  const currentRepins = latest.repin_count != null ? Number(latest.repin_count) : null;

  const pinCreatedAt =
    sorted.find((s) => s?.created_at_pinterest || s?.created_at)?.created_at_pinterest ??
    sorted.find((s) => s?.created_at)?.created_at ??
    null;
  const sharedAgeSnap = sorted.find((s) => s?.pin_age_days != null || s?.pinAgeDays != null);
  const sharedPinAgeDays = sharedAgeSnap ? (sharedAgeSnap.pin_age_days ?? sharedAgeSnap.pinAgeDays) : undefined;

  const latestDayMs = Date.parse(`${latest.snapshot_date}T00:00:00Z`);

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

  const isFresh = refDate == null || stalenessDays <= MAX_24H_VELOCITY_STALENESS_DAYS;
  let daily_save_velocity = isFresh && currentSaves !== null ? 0 : null;
  let delta_saves_24h = isFresh && currentSaves !== null ? 0 : null;
  let daily_repin_velocity = null;
  let delta_repins_24h = null;

  if (isFresh) {
    const priorSaveSnap = sorted.slice(1).find((s) => s.save_count !== null) || sorted[1];
    if (currentSaves !== null && priorSaveSnap) {
      const prevSaves = priorSaveSnap.save_count != null ? Number(priorSaveSnap.save_count) : null;
      const priorSaveMs = Date.parse(`${priorSaveSnap.snapshot_date}T00:00:00Z`);
      const saveDaysDiff = Math.max(1, Math.round((latestDayMs - priorSaveMs) / 86400000));
      const saveStepOpts = {
        prevIsHydrated: priorSaveSnap.is_hydrated,
        elapsedDays: saveDaysDiff,
        pinAgeDays: latest.pin_age_days ?? latest.pinAgeDays ?? sharedPinAgeDays,
        pinCreatedAt,
        currentDate: latest.snapshot_date
      };
      const isSaveCeiling = currentSaves >= PINTEREST_METRIC_CEILING || (prevSaves !== null && prevSaves >= PINTEREST_METRIC_CEILING);
      const isJump = isSaveCeiling || isMultiStageHydrationJump(priorSaveSnap, latest, saveStepOpts);
      const isPriorUnhydrated = (
        prevSaves === null ||
        priorSaveSnap.is_hydrated === false ||
        (prevSaves === 0 && priorSaveSnap.is_hydrated !== true)
      );
      const prevSavesAllowed = prevSaves !== null && (prevSaves > 0 || (prevSaves === 0 && priorSaveSnap.is_hydrated === true));
      if (isPriorUnhydrated) {
        daily_save_velocity = 0;
        delta_saves_24h = null;
      } else if (isJump) {
        daily_save_velocity = 0;
        delta_saves_24h = 0;
      } else if (prevSavesAllowed && currentSaves >= prevSaves) {
        delta_saves_24h = Math.min(PINTEREST_SAVE_CEILING_CAP, Math.round((currentSaves - prevSaves) / saveDaysDiff));
        daily_save_velocity = Math.min(PINTEREST_SAVE_CEILING_CAP, Math.round(((currentSaves - prevSaves) / saveDaysDiff) * 100) / 100);
      }
    }

    const priorRepinSnap = sorted.slice(1).find((s) => s.repin_count !== null) || null;
    if (currentRepins !== null && priorRepinSnap) {
      const prevRepins = Number(priorRepinSnap.repin_count);
      const priorRepinMs = Date.parse(`${priorRepinSnap.snapshot_date}T00:00:00Z`);
      const repinDaysDiff = Math.max(1, Math.round((latestDayMs - priorRepinMs) / 86400000));
      daily_repin_velocity = calculateDailyRepinVelocity({
        currentRepins,
        baselineRepins: prevRepins,
        currentSaves,
        baselineSaves: priorRepinSnap.save_count,
        currentDate: latest.snapshot_date,
        baselineDate: priorRepinSnap.snapshot_date,
        prevIsHydrated: priorRepinSnap.is_hydrated,
        pinAgeDays: latest.pin_age_days ?? latest.pinAgeDays ?? sharedPinAgeDays,
        pinCreatedAt
      });
      delta_repins_24h = daily_repin_velocity > 0
        ? Math.min(PINTEREST_SAVE_CEILING_CAP, Math.round((currentRepins - prevRepins) / repinDaysDiff))
        : 0;
    }
  }

  const saveSnaps = sorted.filter((s) => s.save_count !== null);
  const saveLatestMs = saveSnaps.length > 0 ? Date.parse(`${saveSnaps[0].snapshot_date}T00:00:00Z`) : NaN;
  const saveOldestMs = saveSnaps.length > 0 ? Date.parse(`${saveSnaps[saveSnaps.length - 1].snapshot_date}T00:00:00Z`) : NaN;
  const saveSpanDays = Number.isFinite(saveLatestMs) && Number.isFinite(saveOldestMs)
    ? Math.max(0, Math.round((saveLatestMs - saveOldestMs) / 86400000))
    : 0;

  function getGainsForWindow(windowDays) {
    if (saveSnaps.length < 2 || currentSaves === null || currentSaves < 0) return null;
    if (currentSaves === 0 && latest.is_hydrated !== true) return null;
    const minSpanDays = Math.max(ROLLING_GAINS_7D_MIN_SPAN_DAYS, windowDays);
    const maxStalenessDays = windowDays === ROLLING_GAINS_7D_MIN_SPAN_DAYS
      ? MAX_7D_GAINS_STALENESS_DAYS
      : Math.ceil(windowDays * 0.4);
    const maxBaselineGapDays = windowDays === ROLLING_GAINS_7D_MIN_SPAN_DAYS
      ? MAX_7D_BASELINE_GAP_DAYS
      : (windowDays + Math.ceil(windowDays * 0.4));
    if (saveSpanDays < minSpanDays) return null;
    if (refDate != null && stalenessDays > maxStalenessDays) return null;

    let bestSnap = null;
    let bestIdx = -1;
    let bestActualSpanDays = Infinity;
    let minDiff = Infinity;

    for (let i = 1; i < saveSnaps.length; i++) {
      const s = saveSnaps[i];
      const sTime = Date.parse(`${s.snapshot_date}T00:00:00Z`);
      if (!Number.isFinite(sTime)) continue;
      const actualSpanDays = Math.round((saveLatestMs - sTime) / 86400000);
      if (actualSpanDays < minSpanDays) continue;
      const snapDaysAgo = Math.round((anchorDayMs - sTime) / 86400000);
      const diff = Math.abs(snapDaysAgo - windowDays);
      if (diff < minDiff) {
        minDiff = diff;
        bestSnap = s;
        bestIdx = i;
        bestActualSpanDays = actualSpanDays;
      }
    }

    if (!bestSnap || bestActualSpanDays > maxBaselineGapDays) {
      return null;
    }

    const baseSaves = bestSnap.save_count != null ? Number(bestSnap.save_count) : null;
    if (bestSnap.save_count == null || baseSaves === null || baseSaves < 0 || (baseSaves === 0 && bestSnap.is_hydrated !== true)) {
      return null;
    }

    // Suppress Pinterest 10,000,001 (10M+) ceiling sentinel transitions on BOTH endpoints or any step in the window
    if (currentSaves >= PINTEREST_METRIC_CEILING || baseSaves >= PINTEREST_METRIC_CEILING) {
      return 0;
    }

    // Check every consecutive non-null save transition across the window so mid-window NULL save rows
    // never clobber valid gains while any single-step hydration or ceiling spike returns 0.
    for (let k = bestIdx; k > 0; k--) {
      const stepPrevSaves = saveSnaps[k]?.save_count != null ? Number(saveSnaps[k].save_count) : null;
      const stepCurrSaves = saveSnaps[k - 1]?.save_count != null ? Number(saveSnaps[k - 1].save_count) : null;
      if (
        (stepPrevSaves !== null && stepPrevSaves >= PINTEREST_METRIC_CEILING) ||
        (stepCurrSaves !== null && stepCurrSaves >= PINTEREST_METRIC_CEILING)
      ) {
        return 0;
      }
      if (isMultiStageHydrationJump(saveSnaps[k], saveSnaps[k - 1], {
        prevIsHydrated: saveSnaps[k].is_hydrated,
        pinCreatedAt,
        pinAgeDays: saveSnaps[k - 1]?.pin_age_days ?? saveSnaps[k - 1]?.pinAgeDays ?? sharedPinAgeDays,
        currentDate: saveSnaps[k - 1]?.snapshot_date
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
    gains_7d: getGainsForWindow(ROLLING_GAINS_7D_MIN_SPAN_DAYS)
  };
}
