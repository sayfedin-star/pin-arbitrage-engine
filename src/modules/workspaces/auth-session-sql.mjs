/**
 * src/modules/workspaces/auth-session-sql.mjs
 *
 * Layer-3 PG16 HOT-column SQL primitives for the lease-free Zone-A Auth Session Guard
 * (Decision 1A parallel mode & 3A batched telemetry). Consumed exclusively by
 * `src/modules/workspaces/auth-session-guard.mjs`.
 */

import { toTimestampMs as parseTsMs } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';

const AUTH_COOLDOWN_MIN_SEC = 60;
const AUTH_COOLDOWN_MAX_SEC = 120;
const DEFAULT_COOLDOWN_SEC = 90;
export const UNHEALTHY_COOKIE_STATES = new Set(['expired', 'missing', 'decrypt_failed']);

export const isVaultSource = (src) => String(src || '').trim().startsWith('workspace:');

function clampAuthInt(raw, fallback, min, max) {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

export function clampCooldownSec(raw) {
  return clampAuthInt(raw, DEFAULT_COOLDOWN_SEC, AUTH_COOLDOWN_MIN_SEC, AUTH_COOLDOWN_MAX_SEC);
}

export function toAuthTsMs(raw) {
  const ms = parseTsMs(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

export function toAuthIsoOrNull(raw) {
  const ms = toAuthTsMs(raw);
  return ms > 0 ? new Date(ms).toISOString() : null;
}

function toAuthDateStrOrNull(raw) {
  if (!raw) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? raw.toISOString().slice(0, 10) : null;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const ms = toAuthTsMs(s);
  return ms > 0 ? new Date(ms).toISOString().slice(0, 10) : null;
}

/**
 * Normalizes the UTC daily counter: yesterday's counter reads as `0` today.
 */
export function resolveTodayDailyRequests(row, nowMs) {
  const dailyDate = row ? toAuthDateStrOrNull(row.auth_daily_date) : null;
  const rawDaily = row ? Number(row.auth_daily_requests) : 0;
  const isTodayUtc = Boolean(dailyDate) && dailyDate === new Date(nowMs).toISOString().slice(0, 10);
  return {
    dailyDate,
    dailyRequests: isTodayUtc && Number.isFinite(rawDaily) && rawDaily > 0 ? Math.floor(rawDaily) : 0
  };
}

export function formatGuardStateRow(wid, row, nowMs) {
  if (!row || typeof row !== 'object') {
    return {
      workspaceId: wid, rowFound: false, cookieHealth: null, cooldownUntil: null,
      cooldownActive: false, cooldownRemainingSec: 0, dailyDate: null, dailyRequests: 0
    };
  }
  const cooldownUntilMs = toAuthTsMs(row.auth_cooldown_until);
  const { dailyDate, dailyRequests } = resolveTodayDailyRequests(row, nowMs);
  return {
    workspaceId: wid, rowFound: true,
    cookieHealth: row.cookie_health ? String(row.cookie_health).trim().toLowerCase() : null,
    cooldownUntil: toAuthIsoOrNull(row.auth_cooldown_until),
    cooldownActive: cooldownUntilMs > nowMs,
    cooldownRemainingSec: cooldownUntilMs > nowMs ? Math.ceil((cooldownUntilMs - nowMs) / 1000) : 0,
    dailyDate, dailyRequests
  };
}

export async function fetchAuthGuardRowSql(sql, wid) {
  const rows = await sql`
    SELECT cookie_health, auth_cooldown_until, auth_daily_date, auth_daily_requests
    FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;
  `;
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

export async function persistVaultCookieExpiredSql(sql, workspaceId, cookieSource, errMsg) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !wid || !isVaultSource(cookieSource)) return;
  const safeErr = redactSecrets(String(errMsg || 'Session cookie expired')).slice(0, 128);
  try {
    await sql`UPDATE workspace_settings SET cookie_health = 'expired', cookie_checked_at = NOW(), cookie_last_error = ${safeErr}, updated_at = NOW() WHERE workspace_id = ${wid};`;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[auth-session-guard] Failed to persist expired cookie_health for ws=${wid}:`, redactSecrets(err?.message || String(err)));
  }
}

export async function persistVaultCookieValidSql(sql, workspaceId, cookieSource) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !wid || !isVaultSource(cookieSource)) return;
  try {
    await sql`UPDATE workspace_settings SET cookie_health = 'valid', cookie_checked_at = NOW(), cookie_last_error = NULL, updated_at = NOW() WHERE workspace_id = ${wid} AND cookie_health IN ('untested', 'expired');`;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[auth-session-guard] Failed to persist valid cookie_health for ws=${wid}:`, redactSecrets(err?.message || String(err)));
  }
}

/**
 * Batched UTC daily telemetry flush (one HOT UPDATE per 20 requests / 10s / `finally`),
 * replacing the per-request `UPDATE workspace_settings` that serialized 20 shards on one tuple lock.
 * `delta = { requests }`. Returns the number of requests flushed (`0` when skipped).
 */
export async function flushAuthTelemetryDelta(sql, workspaceId, delta = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const n = clampAuthInt(delta?.requests, 0, 0, 100_000);
  if (typeof sql !== 'function' || !wid || n <= 0) return 0;
  try {
    await sql`
      UPDATE workspace_settings
      SET auth_daily_requests = CASE WHEN auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date THEN auth_daily_requests + ${n} ELSE ${n} END,
          auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date
      WHERE workspace_id = ${wid};
    `;
    return n;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[auth-session-guard] Telemetry flush failed for ws=${wid}:`, redactSecrets(err?.message || String(err)));
    return 0;
  }
}

/**
 * Persists the short (60-120s) global cooldown safety valve.
 */
export async function recordCooldownSql(sql, wid, { status = 429, retryAfterSec = DEFAULT_COOLDOWN_SEC, reason = '' } = {}) {
  if (typeof sql !== 'function' || !wid) return { ok: false, skipped: true };
  const safeSec = clampCooldownSec(retryAfterSec);
  const safeStatus = clampAuthInt(status, 429, 400, 599);
  const safeReason = redactSecrets(String(reason || `HTTP_${safeStatus}_AUTH_COOLDOWN`)).slice(0, 128);
  try {
    const rows = await sql`
      UPDATE workspace_settings
      SET auth_cooldown_until = GREATEST(COALESCE(auth_cooldown_until, NOW()), NOW() + (${safeSec} * INTERVAL '1 second'))
      WHERE workspace_id = ${wid} RETURNING auth_cooldown_until;
    `;
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    return {
      ok: true, status: safeStatus, retryAfterSec: safeSec, reason: safeReason,
      cooldownUntil: toAuthIsoOrNull(row?.auth_cooldown_until) || new Date(Date.now() + safeSec * 1000).toISOString()
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[auth-session-guard] Cooldown update failed for ws=${wid}:`, redactSecrets(err?.message || String(err)));
    return { ok: false, transient: true };
  }
}
