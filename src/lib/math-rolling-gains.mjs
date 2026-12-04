/**
 * Rolling Multi-Day Snapshot Gains Calculator
 */

import { isMultiStageHydrationJump, isRepinHydrationJump } from './math-hydration.mjs';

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
