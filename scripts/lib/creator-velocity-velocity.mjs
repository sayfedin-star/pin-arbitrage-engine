/**
 * scripts/lib/creator-velocity-velocity.mjs
 *
 * Freshness predicates, 10-minute Pidgets dedup guards, UTC calendar-day gates,
 * 7-day empty-annotation cooldowns, and normalized 24h velocity calculation for Creator Fleet.
 */

import { calculateDailyVelocity } from '../../src/lib/math-scoring.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import {
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays
} from '../../src/modules/workspaces/settings-helpers.mjs';
import {
  CREATOR_PIDGETS_DEDUP_WINDOW_MS,
  PHASE2_PIDGETS_DEDUP_MINUTES,
  isOvernightCreatorTrigger
} from './creator-velocity-context.mjs';

export function resolveCreatorForceRefresh(options = {}) {
  if (options.forceRefresh !== undefined) return Boolean(options.forceRefresh);
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const envForce = String(env?.FORCE_REFRESH ?? '').trim().toLowerCase();
  if (envForce === 'false' || envForce === '0') return false;
  if (process.argv.includes('--force') || envForce === 'true' || envForce === '1') return true;
  if (isOvernightCreatorTrigger(options, env)) return false;
  return env?.GITHUB_EVENT_NAME === 'workflow_dispatch';
}

/**
 * Builds the Phase 2 SQL freshness predicate:
 * - Overnight sequential train (`trigger_source === 'overnight'`): same-UTC-day skip so pins
 *   already hydrated (or attempted) today in Daily Pulse Stage 1B are not re-fetched.
 * - Daytime interactive sweeps: 10-minute Pidgets dedup window + 18h deep freshness gate.
 */
export function buildCreatorPhase2FreshnessClause(sqlTag, options = {}) {
  const livePinGuard = liveMasterPinPredicateSql(sqlTag, 'p');
  const forceRefresh = resolveCreatorForceRefresh(options);
  if (forceRefresh) {
    return sqlTag`(${livePinGuard})`;
  }
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  if (isOvernightCreatorTrigger(options, env)) {
    return sqlTag`(
      ${livePinGuard}
      AND COALESCE(p.metadata->>'hydration_attempted_utc', '') <> TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD')
      AND (
        p.last_scraped_at IS NULL
        OR p.save_count IS NULL
        OR (p.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
      )
    )`;
  }
  const pidgetsDedupMinutes = Math.max(1, Number(options.pidgetsDedupMinutes || PHASE2_PIDGETS_DEDUP_MINUTES));
  const deepFreshnessHours = Math.max(1, Number(options.deepFreshnessHours || 18));
  const retryEnabled = normalizeEmptyAnnotationRetryEnabled(options.emptyAnnotationRetryEnabled, true);
  const retryDays = normalizeEmptyAnnotationRetryDays(options.emptyAnnotationRetryDays, 7);
  const emptyAnnSatisfiedClause = retryEnabled
    ? sqlTag`(
        COALESCE(p.metadata->>'empty_annotation_retried_at', '') ~ '^\\d{4}-\\d{2}-\\d{2}T'
        OR (
          COALESCE(p.metadata->>'deep_dna_checked_at', '') ~ '^\\d{4}-\\d{2}-\\d{2}T'
          AND (p.metadata->>'deep_dna_checked_at')::timestamptz > NOW() - MAKE_INTERVAL(days => ${retryDays})
        )
      )`
    : sqlTag`(COALESCE(p.metadata->>'deep_dna_checked_at', '') ~ '^\\d{4}-\\d{2}-\\d{2}T')`;
  return sqlTag`(
    ${livePinGuard}
    AND (
      p.last_scraped_at IS NULL
      OR (p.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
      OR p.last_scraped_at < NOW() - MAKE_INTERVAL(hours => ${deepFreshnessHours})
      OR (
        p.created_at_pinterest IS NOT NULL
        AND (
          (jsonb_typeof(p.visual_annotations) = 'array' AND jsonb_array_length(p.visual_annotations) > 0)
          OR ${emptyAnnSatisfiedClause}
        )
        AND p.last_scraped_at < NOW() - MAKE_INTERVAL(mins => ${pidgetsDedupMinutes})
      )
    )
  )`;
}

export function isSameUtcCalendarDay(tsRaw, nowMs = Date.now()) {
  if (!tsRaw) return false;
  const tsMs = typeof tsRaw === 'number'
    ? tsRaw
    : (tsRaw instanceof Date ? tsRaw.getTime() : Date.parse(String(tsRaw)));
  if (!Number.isFinite(tsMs) || tsMs <= 0) return false;
  const d1 = new Date(tsMs);
  const d2 = new Date(nowMs);
  return (
    d1.getUTCFullYear() === d2.getUTCFullYear() &&
    d1.getUTCMonth() === d2.getUTCMonth() &&
    d1.getUTCDate() === d2.getUTCDate()
  );
}

export function isWithinCreatorPidgetsDedupWindow(
  lastScrapedAt,
  nowMs = Date.now(),
  windowMs = CREATOR_PIDGETS_DEDUP_WINDOW_MS,
  options = {}
) {
  if (!lastScrapedAt || windowMs <= 0) return false;
  const env = options?.env && typeof options.env === 'object' ? options.env : process.env;
  if (windowMs === CREATOR_PIDGETS_DEDUP_WINDOW_MS && isOvernightCreatorTrigger(options, env)) {
    return isSameUtcCalendarDay(lastScrapedAt, nowMs);
  }
  const ts = new Date(lastScrapedAt).getTime();
  if (!Number.isFinite(ts)) return false;
  const elapsed = nowMs - ts;
  return elapsed >= 0 && elapsed < windowMs;
}

/**
 * Multi-Day Time-Normalized Velocity Calculation with Prior-Day SSOT Deferral
 * [INVARIANT: PRIOR-DAY-SSOT-VELOCITY]
 * [INVARIANT: ANTI-HYDRATION-SPIKE]
 */
export function computeNormalized24hVelocity(pin, freshSaves, prevSaves, _prevVelocity, freshRepins = 0, prevRepins = 0, options = {}) {
  const now = options.nowMs != null ? new Date(options.nowMs) : new Date();
  const nowUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const resolvedCreatedAt = options.pinCreatedAt ?? pin.created_at_pinterest ?? null;
  const baselineDateVal = pin.last_updated_at || pin.last_scraped_at || resolvedCreatedAt;
  let isSameDay = false;
  let elapsedDays = 1;

  if (baselineDateVal) {
    const baseD = baselineDateVal instanceof Date ? baselineDateVal : new Date(baselineDateVal);
    if (!isNaN(baseD.getTime())) {
      const baseUtcMidnight = Date.UTC(baseD.getUTCFullYear(), baseD.getUTCMonth(), baseD.getUTCDate());
      const msDiff = nowUtcMidnight - baseUtcMidnight;
      const days = Math.round(msDiff / 86400000);
      if (days <= 0 && (pin.last_updated_at || pin.last_scraped_at)) {
        isSameDay = true;
      }
      elapsedDays = Math.max(1, days);
    }
  }

  if (isSameDay) {
    return { velocity: null, deltaSaves: null, isSameDay: true, elapsedDays: 0 };
  }

  const prevIsHydrated = options.prevIsHydrated !== undefined ? Boolean(options.prevIsHydrated) : Boolean(pin.is_hydrated);
  if (prevSaves === null || prevSaves === undefined || (prevSaves <= 0 && !prevIsHydrated)) {
    return { velocity: 0, deltaSaves: null, isSameDay: false, elapsedDays };
  }

  const deltaSaves = Math.max(0, freshSaves - prevSaves);
  const baseDateRaw = pin.last_updated_at || pin.last_scraped_at || resolvedCreatedAt || null;
  if (baseDateRaw && (prevSaves > 0 || (prevSaves === 0 && prevIsHydrated))) {
    const computed = calculateDailyVelocity({
      currentSaves: freshSaves,
      baselineSaves: prevSaves,
      prevIsHydrated,
      currentRepins: freshRepins,
      baselineRepins: prevRepins ?? 0,
      currentDate: now,
      baselineDate: baseDateRaw,
      createdAt: resolvedCreatedAt,
      pinCreatedAt: resolvedCreatedAt,
      maxCap: 25000
    });
    return {
      velocity: computed,
      deltaSaves: (computed === 0 && deltaSaves > 0 && !prevIsHydrated) ? null : deltaSaves,
      isSameDay: false,
      elapsedDays
    };
  }

  let velocity = 0;
  if (prevSaves > 0 && prevIsHydrated) {
    velocity = Math.round((deltaSaves / elapsedDays) * 10) / 10;
  }

  if (!Number.isFinite(velocity) || velocity < 0) {
    velocity = 0;
  }

  return { velocity, deltaSaves, isSameDay: false, elapsedDays };
}
