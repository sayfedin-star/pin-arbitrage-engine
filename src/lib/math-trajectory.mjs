/**
 * Pin Dossier Trajectory Sanitizer
 */

import { parseNullableFiniteNumber, isMultiStageHydrationJump, isRepinHydrationJump } from './math-hydration.mjs';
import { PINTEREST_METRIC_CEILING, PINTEREST_SAVE_CEILING_CAP } from './hydration-sql.mjs';
import { deriveDisplacedOrigin } from '../domain/dual-serp-origin.mjs';

const PINTEREST_CEILING_VALUE = PINTEREST_METRIC_CEILING;

/**
 * In-memory trajectory sanitizer for Pin Dossier payloads.
 * Preserves authentic historical save/repin counts and computes clean daily save & repin velocity:
 * MAX(0, (curr - prev) / days_diff)
 */
export function sanitizeDossierTrajectory(dossier) {
  if (!dossier || typeof dossier !== 'object') return dossier;
  const hasCanonicalDailyRows = Boolean(
    dossier.trajectory && typeof dossier.trajectory === 'object' &&
    !Array.isArray(dossier.trajectory) && Array.isArray(dossier.trajectory.daily_rows)
  );
  const traj = hasCanonicalDailyRows
    ? dossier.trajectory.daily_rows
    : (Array.isArray(dossier.daily_trajectory)
      ? dossier.daily_trajectory
      : (Array.isArray(dossier.trajectory) ? dossier.trajectory : (Array.isArray(dossier.snapshots) ? dossier.snapshots : null)));
  if (!Array.isArray(traj) || traj.length === 0) return dossier;

  const VELOCITY_CAP = PINTEREST_SAVE_CEILING_CAP;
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

  const distinctCalDays = new Set(chrono.map((x) => snapDateStr(x)).filter(Boolean)).size;
  const isDay1Only = Boolean(dossier.creative?.is_day1_baseline === true || distinctCalDays <= 1);

  if (chrono[0]) {
    if (chrono[0].is_hydration_jump === undefined) {
      chrono[0].is_hydration_jump = false;
    }
    chrono[0].is_baseline = true;
    chrono[0].daily_save_velocity = null;
    chrono[0].daily_repin_velocity = null;
    chrono[0].window_24h_velocity = null;
    chrono[0].window_24h_delta = null;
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
    const currRepins = parseNullableFiniteNumber(curr.repin_count);
    const prevRepins = parseNullableFiniteNumber(prev.repin_count);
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
    let priorCalOpts = null;
    if (priorCalSnap) {
      const priorCalMs = Date.parse(snapDateStr(priorCalSnap));
      priorCalElapsed = (Number.isFinite(currMs) && Number.isFinite(priorCalMs) && currMs >= priorCalMs)
        ? Math.max(1, Math.round((currMs - priorCalMs) / 86400000))
        : 1;
      priorCalOpts = {
        prevIsHydrated: priorCalSnap.is_hydrated,
        elapsedDays: priorCalElapsed,
        pinAgeDays,
        pinCreatedAt: curr.created_at_pinterest ?? priorCalSnap.created_at_pinterest ?? effectiveDossierCreatedAt,
        currentDate: currDayStr || undefined
      };
      priorCalJump = isMultiStageHydrationJump(priorCalSnap, curr, priorCalOpts);
    }

    const priorCalSaves = priorCalSnap ? parseNullableFiniteNumber(priorCalSnap.save_count) : null;
    const isSaveCeiling = (currSaves !== null && currSaves >= PINTEREST_CEILING_VALUE)
      || (prevSaves !== null && prevSaves >= PINTEREST_CEILING_VALUE);
    const isPriorCalSaveCeiling = (currSaves !== null && currSaves >= PINTEREST_CEILING_VALUE)
      || (priorCalSaves !== null && priorCalSaves >= PINTEREST_CEILING_VALUE);
    const stepJump = (isSameDayStep && priorCalSnap && prevSaves === 0 && !priorCalJump && !isSaveCeiling)
      ? false
      : (isSaveCeiling || isMultiStageHydrationJump(prev, curr, stepOpts));
    const isJump = stepJump || priorCalJump || isPriorCalSaveCeiling;

    const priorCalRepins = priorCalSnap ? parseNullableFiniteNumber(priorCalSnap.repin_count) : null;
    const existingRepinVel = parseNullableFiniteNumber(curr.daily_repin_velocity);

    if (isJump) {
      curr.is_hydration_jump = true;
      curr.velocity_mode = 'hydration_jump';
      curr.step_save_delta = 0;
      curr.daily_save_velocity = 0;
      curr.daily_repin_velocity = currRepins === null ? null : 0;
      curr.window_24h_velocity = 0;
      curr.window_24h_delta = 0;
    } else if (currSaves === null) {
      curr.step_save_delta = null;
      curr.daily_save_velocity = null;
      curr.window_24h_delta = null;
      curr.window_24h_velocity = null;
      curr.daily_repin_velocity = currRepins === null ? existingRepinVel : null;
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

      const priorCalAllowsVelocity = Boolean(
        priorCalSnap &&
        priorCalSaves !== null &&
        (priorCalSaves > 0 || (priorCalSaves === 0 && priorCalSnap.is_hydrated === true))
      );
      if (priorCalAllowsVelocity && currSaves !== null) {
        const calDiff = isPriorCalSaveCeiling
          ? 0
          : Math.max(0, currSaves - priorCalSaves);
        curr.window_24h_delta = calDiff;
        curr.window_24h_velocity = clampVel(calDiff / priorCalElapsed);
        if (isSameDayStep) {
          curr.daily_save_velocity = curr.window_24h_velocity;
        }
      } else {
        curr.window_24h_delta = Math.max(0, curr.step_save_delta);
        curr.window_24h_velocity = curr.daily_save_velocity;
      }

      const isRepinCeiling = (currRepins !== null && currRepins >= PINTEREST_CEILING_VALUE)
        || (prevRepins !== null && prevRepins >= PINTEREST_CEILING_VALUE)
        || (priorCalRepins !== null && priorCalRepins >= PINTEREST_CEILING_VALUE);
      const isPriorCalRepinJump = priorCalSnap ? isRepinHydrationJump(priorCalSnap, curr, priorCalOpts) : false;
      const isPrevRepinJump = isRepinHydrationJump(prev, curr, stepOpts);
      if (currRepins === null) {
        curr.daily_repin_velocity = existingRepinVel;
      } else if (isRepinCeiling) {
        curr.daily_repin_velocity = 0;
      } else if (priorCalSnap && priorCalRepins !== null) {
        if (isPriorCalRepinJump) {
          curr.daily_repin_velocity = 0;
          curr.is_repin_hydration_jump = true;
        } else {
          const calRepinDiff = Math.max(0, currRepins - priorCalRepins);
          curr.daily_repin_velocity = clampVel(calRepinDiff / priorCalElapsed);
        }
      } else if (prevRepins !== null && (prevRepins > 0 || (prevRepins === 0 && prev.is_hydrated === true && rawStepElapsed >= 1))) {
        if (isPrevRepinJump) {
          curr.daily_repin_velocity = 0;
          curr.is_repin_hydration_jump = true;
        } else {
          const stepRepinDiff = Math.max(0, currRepins - prevRepins);
          curr.daily_repin_velocity = clampVel(stepRepinDiff / elapsed);
        }
      } else if (isPrevRepinJump || isPriorCalRepinJump) {
        curr.daily_repin_velocity = 0;
        curr.is_repin_hydration_jump = true;
      } else {
        curr.daily_repin_velocity = existingRepinVel !== null ? clampVel(existingRepinVel) : null;
      }
    }
  }

  for (const day of chrono) {
    if (isDay1Only) {
      day.is_baseline = true;
      day.daily_save_velocity = null;
      day.daily_repin_velocity = null;
      day.window_24h_velocity = null;
      day.window_24h_delta = null;
    }
    if (Array.isArray(day.ranking_keywords)) {
      for (const kw of day.ranking_keywords) {
        if (!kw || typeof kw !== 'object') continue;
        const pickPos = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 1 ? Math.trunc(Number(v)) : null);
        const authPos = pickPos(kw.rank_position);
        const guestPos = pickPos(kw.guest_rank_position);
        const lastKnownAuth = pickPos(kw.last_known_rank);
        const lastKnownGuest = pickPos(kw.last_known_guest_rank);
        const isDisplaced = Boolean(kw.is_displaced) || (authPos === null && guestPos === null);
        kw.is_displaced = isDisplaced;
        kw.rank_position = isDisplaced ? null : authPos;
        kw.guest_rank_position = isDisplaced ? null : guestPos;
        kw.last_known_rank = lastKnownAuth;
        kw.last_known_guest_rank = lastKnownGuest;
        kw.displaced_origin = isDisplaced
          ? (kw.displaced_origin ?? deriveDisplacedOrigin({ ...kw, is_displaced: true }))
          : null;
      }
    }
  }

  const desc = [...chrono].reverse();
  const out = { ...dossier };
  if (hasCanonicalDailyRows) {
    out.trajectory = {
      ...dossier.trajectory,
      order: 'desc',
      is_day1_baseline: isDay1Only,
      daily_rows: desc
    };
  }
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

    const rawTrajVel = parseNullableFiniteNumber(desc[0].window_24h_velocity ?? desc[0].daily_save_velocity);
    const rawCreativeVel = parseNullableFiniteNumber(nextCreative.daily_save_velocity);
    if (isDay1Only) {
      nextCreative.is_day1_baseline = true;
      nextCreative.daily_save_velocity = null;
      nextCreative.daily_repin_velocity = null;
      nextCreative.delta_saves_24h = null;
      nextCreative.delta_repins_24h = null;
    } else if (nextCreative._trajectoryStale24h) {
      nextCreative.daily_save_velocity = nextCreative.save_count === null && rawTrajVel === null && rawCreativeVel === null ? null : 0;
    } else if (nextCreative.save_count !== null && nextCreative.save_count >= PINTEREST_CEILING_VALUE) {
      nextCreative.daily_save_velocity = 0;
      if (nextCreative.delta_saves_24h !== null && nextCreative.delta_saves_24h !== undefined) {
        nextCreative.delta_saves_24h = 0;
      }
    } else if (rawTrajVel === null && rawCreativeVel === null) {
      nextCreative.daily_save_velocity = null;
    } else {
      nextCreative.daily_save_velocity = clampVel(
        safeFiniteNum(desc[0].window_24h_velocity ?? desc[0].daily_save_velocity ?? nextCreative.daily_save_velocity, 0)
      );
    }
    out.creative = nextCreative;
  }
  return out;
}
