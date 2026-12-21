/**
 * src/modules/newborn/settings-schedule.mjs
 *
 * Pure Newborn Periodic Re-Hunt & Automation Schedule Evaluator (`< 120 LOC`).
 * Extracted from `src/modules/newborn/settings-defaults.mjs` to keep settings modules
 * comfortably under `< 485 LOC`.
 *
 * Supports:
 * - Periodic Newborn re-hunt cadences (`0` = Once, `7`, `10`, `14`, `30` days; default `10d`)
 * - Automatic 2-empty-cycle cadence relaxation to `30d`
 * - 100% daily velocity polling evaluation
 */

import { parseStrictFiniteNumber } from '../../lib/validators.mjs';
import {
  DEFAULT_NEWBORN_SETTINGS,
  normalizeNewbornSettings
} from './settings-defaults.mjs';

const VALID_REHUNT_DAYS = new Set([0, 7, 10, 14, 30]);
const DAY_MS = 86_400_000;

export function parseNullableNewbornCadenceDays(raw, fieldName = 'newborn_cadence_days') {
  if (raw === undefined) return { provided: false, value: null };
  if (raw === null || raw === '') return { provided: true, value: null };
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    const err = new Error(`${fieldName} must be one of 0, 7, 10, 14, 30, or null.`);
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }
  const trimmed = typeof raw === 'string' ? raw.trim() : raw;
  if (trimmed === '') return { provided: true, value: null };
  const n = Number(trimmed);
  if (!Number.isInteger(n) || !VALID_REHUNT_DAYS.has(n)) {
    const err = new Error(`${fieldName} must be one of 0 (Once), 7, 10, 14, 30 days, or null.`);
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }
  return { provided: true, value: n };
}

function computeDeterministicStaggerOffsetDays(staggerKey, effectiveDays) {
  if (staggerKey === null || staggerKey === undefined || staggerKey === '') return 0;
  const str = String(staggerKey).trim();
  if (!str) return 0;
  const bucketCount = Math.max(1, Math.floor(Number(effectiveDays) || 1));
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash % bucketCount;
}

/**
 * Computes the next scheduled Newborn re-hunt timestamp (`ISO` string or `null` for Once-only).
 * Floors `fromDate` to UTC midnight (`00:00:00.000Z`) so off-peak crons never suffer +24h cadence slip,
 * applies 2-empty-cycle auto-relaxation to `30d`, and optionally adds a deterministic
 * `staggerKey` day offset (`0..effectiveDays - 1`) to spread multi-campaign bursts across the full cadence window.
 */
export function computeNextNewbornRehuntAt({
  cadenceDays = 10,
  emptyCycles = 0,
  fromDate = new Date(),
  staggerKey = null
} = {}) {
  const parsedDays = parseStrictFiniteNumber(cadenceDays);
  const rawDays = (parsedDays !== null && parsedDays >= 0)
    ? (parsedDays === 0 ? 0 : Math.max(1, Math.round(parsedDays)))
    : null;
  const baseDays = rawDays !== null && VALID_REHUNT_DAYS.has(rawDays) ? rawDays : 10;
  if (baseDays === 0) return null;
  const parsedCycles = parseStrictFiniteNumber(emptyCycles) ?? 0;
  const effectiveDays = (parsedCycles >= 2 && baseDays < 30) ? 30 : baseDays;
  const baseDate = fromDate instanceof Date ? fromDate : new Date(fromDate);
  const rawMs = Number.isNaN(baseDate.getTime()) ? Date.now() : baseDate.getTime();
  const utcDate = new Date(rawMs);
  const utcMidnightMs = Date.UTC(
    utcDate.getUTCFullYear(),
    utcDate.getUTCMonth(),
    utcDate.getUTCDate()
  );
  const staggerOffsetDays = computeDeterministicStaggerOffsetDays(staggerKey, effectiveDays);
  return new Date(utcMidnightMs + ((effectiveDays + staggerOffsetDays) * DAY_MS)).toISOString();
}

/**
 * Evaluates whether automatic discovery and daily watchlist velocity polling are due right now.
 */
export function evaluateAutomationSchedule(settings = DEFAULT_NEWBORN_SETTINGS, nowInput = new Date()) {
  const normalized = normalizeNewbornSettings(settings);
  const auto = normalized?.automation || {};
  const sched = auto.schedule || {};
  const now = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const nowMs = Number.isNaN(now.getTime()) ? Date.now() : now.getTime();
  const currentUtcHour = new Date(nowMs).getUTCHours();

  const startHour = parseStrictFiniteNumber(sched.target_window_utc?.start_hour) ?? 0;
  const endHour = parseStrictFiniteNumber(sched.target_window_utc?.end_hour) ?? 23;
  const inTargetWindow = startHour <= endHour
    ? (currentUtcHour >= startHour && currentUtcHour <= endHour)
    : (currentUtcHour >= startHour || currentUtcHour <= endHour);

  const lastDiscMs = sched.last_discovery_run_at ? Date.parse(sched.last_discovery_run_at) : NaN;
  const lastPollMs = sched.last_watchlist_poll_at ? Date.parse(sched.last_watchlist_poll_at) : NaN;
  const mostRecentRunMs = Math.max(Number.isFinite(lastDiscMs) ? lastDiscMs : 0, Number.isFinite(lastPollMs) ? lastPollMs : 0);
  const cooldownMs = (parseStrictFiniteNumber(sched.cooldown_minutes) ?? 60) * 60_000;
  const cooldownRemainingMs = mostRecentRunMs > 0 ? Math.max(0, (mostRecentRunMs + cooldownMs) - nowMs) : 0;
  const cooldownActive = cooldownRemainingMs > 0;

  const intervalMinutes = parseStrictFiniteNumber(sched.interval_minutes) ?? 14400;
  const pollMinutes = parseStrictFiniteNumber(sched.watchlist_poll_interval_minutes) ?? 1440;
  const isOnceOnly = sched.cadence === 'once' || intervalMinutes === 0;
  const discIntervalMs = intervalMinutes * 60_000;
  const pollIntervalMs = pollMinutes * 60_000;
  const discoveryIntervalElapsed = isOnceOnly
    ? !Number.isFinite(lastDiscMs)
    : (!Number.isFinite(lastDiscMs) || (nowMs - lastDiscMs) >= discIntervalMs);
  const watchlistIntervalElapsed = !Number.isFinite(lastPollMs) || (nowMs - lastPollMs) >= pollIntervalMs;

  const nextDiscoveryAt = !Number.isFinite(lastDiscMs)
    ? new Date(nowMs + cooldownRemainingMs).toISOString()
    : (isOnceOnly
      ? null
      : new Date(Math.max(nowMs + cooldownRemainingMs, lastDiscMs + discIntervalMs)).toISOString());
  const nextPollMs = Number.isFinite(lastPollMs) ? Math.max(nowMs, lastPollMs + pollIntervalMs) : nowMs;

  return {
    auto_track_enabled: Boolean(auto.auto_track_enabled),
    cadence: sched.cadence || 'every_10d',
    interval_minutes: intervalMinutes,
    watchlist_poll_interval_minutes: pollMinutes,
    in_target_window: inTargetWindow,
    current_utc_hour: currentUtcHour,
    target_window_utc: sched.target_window_utc || { start_hour: 0, end_hour: 23 },
    cooldown_active: cooldownActive,
    cooldown_remaining_seconds: Math.ceil(cooldownRemainingMs / 1000),
    discovery_due: Boolean(auto.auto_track_enabled && inTargetWindow && !cooldownActive && discoveryIntervalElapsed),
    watchlist_poll_due: Boolean(auto.auto_track_enabled && inTargetWindow && !cooldownActive && watchlistIntervalElapsed),
    last_discovery_run_at: sched.last_discovery_run_at || null,
    last_watchlist_poll_at: sched.last_watchlist_poll_at || null,
    next_discovery_at: nextDiscoveryAt,
    next_watchlist_poll_at: new Date(Math.max(nextPollMs, nowMs + cooldownRemainingMs)).toISOString()
  };
}
