/**
 * src/modules/newborn/settings-schedule.mjs
 *
 * Pure Newborn Periodic Re-Hunt Cadence Parser & Next-Hunt Calculator (`< 90 LOC`).
 * Supports periodic Newborn re-hunt cadences (`0` = Once, `7`, `10`, `14`, `30` days; default `10d`)
 * and automatic 2-empty-cycle cadence relaxation to `30d`.
 */

import { parseStrictFiniteNumber } from '../../lib/validators.mjs';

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
