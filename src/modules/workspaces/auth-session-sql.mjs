/**
 * src/modules/workspaces/auth-session-sql.mjs
 *
 * Layer-3 PG16 HOT-column SQL primitives & pure pool telemetry aggregators for the
 * lock-free multi-cookie Zone-A Auth Session Guard (`workspace_cookie_pool`, PK `id`).
 */

import { toTimestampMs as parseTsMs } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';

const AUTH_COOLDOWN_MIN_SEC = 60;
const AUTH_COOLDOWN_MAX_SEC = 120;
const AUTH_COOLDOWN_EXTENDED_MAX_SEC = 600;
const DEFAULT_COOLDOWN_SEC = 90;
const POOL_COOKIE_SOURCE_RE = /^workspace:([1-9]\d*):pool:([1-9]\d*)$/;

export const UNHEALTHY_COOKIE_STATES = new Set(['expired', 'missing', 'decrypt_failed']);

export function buildPoolCookieSource(workspaceId, cookieId) {
  const wid = parseStrictPositiveInt(workspaceId);
  const cid = parseStrictPositiveInt(cookieId);
  return wid && cid ? `workspace:${wid}:pool:${cid}` : '';
}

function parsePoolCookieIdFromSource(cookieSource) {
  const m = POOL_COOKIE_SOURCE_RE.exec(String(cookieSource || '').trim());
  return m ? parseStrictPositiveInt(m[2]) : null;
}

export function resolvePoolCookieId(cookieId = null, cookieSource = '') {
  return parseStrictPositiveInt(cookieId) || parsePoolCookieIdFromSource(cookieSource);
}

export const isVaultSource = (src) => String(src || '').trim().startsWith('workspace:');

function clampAuthInt(raw, fallback, min, max) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

export function clampCooldownSec(raw, maxOrOpts = AUTH_COOLDOWN_MAX_SEC) {
  const rawMax = (maxOrOpts && typeof maxOrOpts === 'object') ? maxOrOpts.maxCooldownSec : maxOrOpts;
  const maxSec = clampAuthInt(rawMax, AUTH_COOLDOWN_MAX_SEC, AUTH_COOLDOWN_MIN_SEC, AUTH_COOLDOWN_EXTENDED_MAX_SEC);
  return clampAuthInt(raw, DEFAULT_COOLDOWN_SEC, AUTH_COOLDOWN_MIN_SEC, maxSec);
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
export function resolveTodayDailyRequests(row, nowMs = Date.now()) {
  const dailyDate = row ? toAuthDateStrOrNull(row.auth_daily_date) : null;
  const rawDaily = row ? Number(row.auth_daily_requests) : 0;
  const isTodayUtc = Boolean(dailyDate) && dailyDate === new Date(nowMs).toISOString().slice(0, 10);
  return {
    dailyDate,
    dailyRequests: isTodayUtc && Number.isFinite(rawDaily) && rawDaily > 0 ? Math.floor(rawDaily) : 0
  };
}

/**
 * Pure aggregator over `workspace_cookie_pool` rows (`0` secret/cookie bytes).
 */
export function aggregatePoolGuardTelemetry(rowsOrRow = null, { nowMs = Date.now() } = {}) {
  const list = Array.isArray(rowsOrRow)
    ? rowsOrRow.filter((r) => r && typeof r === 'object')
    : (rowsOrRow && typeof rowsOrRow === 'object' ? [rowsOrRow] : []);
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);

  let enabledCount = 0;
  let healthyCount = 0;
  let coolingCount = 0;
  let expiredCount = 0;
  let validEnabled = 0;
  let untestedEnabled = 0;
  let expiredEnabled = 0;
  let decryptFailedEnabled = 0;
  let totalDailyRequests = 0;
  let latestDailyDate = null;
  let minCoolingUntilMs = 0;
  let latestCheckedAtMs = 0;
  let latestUnhealthyErr = null;
  let latestUnhealthyErrMs = -1;
  let latestUntestedErr = null;
  let latestUntestedErrMs = -1;

  for (const row of list) {
    const enabled = row.is_enabled !== false;
    const rawHealth = String(row.cookie_health || 'untested').trim().toLowerCase();
    const health = ['untested', 'valid', 'expired', 'decrypt_failed'].includes(rawHealth) ? rawHealth : 'untested';
    const cdMs = toAuthTsMs(row.auth_cooldown_until);
    const isCooling = cdMs > nowMs;
    const checkedMs = toAuthTsMs(row.cookie_checked_at);
    const { dailyDate, dailyRequests } = resolveTodayDailyRequests(row, nowMs);

    totalDailyRequests += dailyRequests;
    if (dailyDate && (!latestDailyDate || dailyDate > latestDailyDate)) latestDailyDate = dailyDate;

    if (!enabled) continue;
    enabledCount += 1;
    if (health === 'expired' || health === 'decrypt_failed') expiredCount += 1;
    if (checkedMs > latestCheckedAtMs) latestCheckedAtMs = checkedMs;

    if (health === 'valid' || health === 'untested') {
      if (health === 'valid') validEnabled += 1;
      else {
        untestedEnabled += 1;
        if (row.cookie_last_error && checkedMs >= latestUntestedErrMs) {
          latestUntestedErrMs = checkedMs;
          latestUntestedErr = String(row.cookie_last_error);
        }
      }
      if (isCooling) {
        coolingCount += 1;
        if (!minCoolingUntilMs || cdMs < minCoolingUntilMs) minCoolingUntilMs = cdMs;
      } else {
        healthyCount += 1;
      }
    } else if (health === 'expired') {
      expiredEnabled += 1;
      if (row.cookie_last_error && checkedMs >= latestUnhealthyErrMs) {
        latestUnhealthyErrMs = checkedMs;
        latestUnhealthyErr = String(row.cookie_last_error);
      }
    } else if (health === 'decrypt_failed') {
      decryptFailedEnabled += 1;
      if (row.cookie_last_error && checkedMs >= latestUnhealthyErrMs) {
        latestUnhealthyErrMs = checkedMs;
        latestUnhealthyErr = String(row.cookie_last_error);
      }
    }
  }

  let cookieHealth = 'missing';
  if (enabledCount > 0) {
    if (validEnabled > 0) cookieHealth = 'valid';
    else if (untestedEnabled > 0) cookieHealth = 'untested';
    else if (expiredEnabled > 0) cookieHealth = 'expired';
    else if (decryptFailedEnabled > 0) cookieHealth = 'decrypt_failed';
  }
  const misconfigured = cookieHealth === 'decrypt_failed';
  const hasCookie = enabledCount > 0 && !misconfigured;
  const isCoolingDown = healthyCount === 0 && coolingCount > 0 && minCoolingUntilMs > nowMs;
  const cooldownUntil = isCoolingDown ? new Date(minCoolingUntilMs).toISOString() : null;
  const cooldownRemainingSec = isCoolingDown ? Math.ceil((minCoolingUntilMs - nowMs) / 1000) : 0;
  const cookieLastError = cookieHealth === 'valid'
    ? null
    : (cookieHealth === 'untested'
        ? latestUntestedErr
        : (cookieHealth === 'expired'
            ? latestUnhealthyErr
            : (misconfigured ? (latestUnhealthyErr || 'SECRET_DECRYPT_FAILED') : null)));

  return {
    rowFound: list.length > 0,
    poolSize: list.length,
    enabledCount,
    healthyCount,
    coolingCount,
    expiredCount,
    hasCookie,
    misconfigured,
    cookieHealth,
    cookieCheckedAt: latestCheckedAtMs > 0 ? new Date(latestCheckedAtMs).toISOString() : null,
    cookieLastError,
    dailyDate: totalDailyRequests > 0 ? todayUtc : latestDailyDate,
    dailyRequests: totalDailyRequests,
    cooldownUntil,
    isCoolingDown,
    cooldownRemainingSec
  };
}

/**
 * Derives read-only Zone-A Guard telemetry (`0` secret/cookie bytes) from `workspace_cookie_pool`.
 * Strictly compliant with `verify-live-evaluators.mjs` (`parallel_mode: true`, 0 `daily_cap`/`lease_active`).
 */
export function buildZoneAGuardTelemetry(rowsOrRow = null, { nowMs = Date.now() } = {}) {
  const agg = aggregatePoolGuardTelemetry(rowsOrRow, { nowMs });
  return {
    daily_requests: agg.dailyRequests,
    daily_date: agg.dailyDate,
    cooldown_until: agg.cooldownUntil,
    is_cooling_down: agg.isCoolingDown,
    parallel_mode: true,
    pool_size: agg.poolSize,
    healthy_count: agg.healthyCount,
    cooling_count: agg.coolingCount,
    expired_count: agg.expiredCount
  };
}

/**
 * Lock-free read-only 15s pool health poll (`0` FOR UPDATE locks).
 */
export async function fetchPoolHealthRowsSql(sql, wid) {
  const rows = await sql`
    SELECT id, cookie_health, cookie_checked_at, auth_cooldown_until, is_enabled
    FROM workspace_cookie_pool
    WHERE workspace_id = ${wid}
    ORDER BY id ASC;
  `;
  return Array.isArray(rows) ? rows : [];
}

export async function fetchSingleCookieHealthSql(sql, wid, cookieId) {
  const cid = parseStrictPositiveInt(cookieId);
  if (!cid) return null;
  const rows = await sql`
    SELECT id, cookie_health, cookie_checked_at, auth_cooldown_until, is_enabled
    FROM workspace_cookie_pool
    WHERE id = ${cid} AND workspace_id = ${wid}
    LIMIT 1;
  `;
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

export async function fetchAuthGuardPoolRowsSql(sql, wid, { cookieId = null } = {}) {
  const cid = parseStrictPositiveInt(cookieId);
  const rows = cid
    ? await sql`
        SELECT id, is_enabled, cookie_health, cookie_checked_at, cookie_last_error,
          auth_cooldown_until, auth_daily_date, auth_daily_requests
        FROM workspace_cookie_pool
        WHERE id = ${cid} AND workspace_id = ${wid}
        LIMIT 1;
      `
    : await sql`
        SELECT id, is_enabled, cookie_health, cookie_checked_at, cookie_last_error,
          auth_cooldown_until, auth_daily_date, auth_daily_requests
        FROM workspace_cookie_pool
        WHERE workspace_id = ${wid}
        ORDER BY id ASC;
      `;
  return Array.isArray(rows) ? rows : [];
}

function resolveVaultCookieTarget(workspaceId, cookieIdOrSource) {
  const wid = parseStrictPositiveInt(workspaceId);
  const cid = typeof cookieIdOrSource === 'number'
    ? parseStrictPositiveInt(cookieIdOrSource)
    : resolvePoolCookieId(null, cookieIdOrSource);
  return { wid, cid };
}

export async function persistVaultCookieExpiredSql(sql, workspaceId, cookieIdOrSource, errMsg) {
  const { wid, cid } = resolveVaultCookieTarget(workspaceId, cookieIdOrSource);
  if (typeof sql !== 'function' || !wid || !cid) return { ok: false, skipped: true, cookieCheckedAt: null };
  const safeErr = redactSecrets(String(errMsg || 'Session cookie expired')).slice(0, 128);
  try {
    const rows = await sql`
      UPDATE workspace_cookie_pool
      SET cookie_health = 'expired',
          cookie_checked_at = NOW(),
          cookie_last_error = ${safeErr},
          updated_at = NOW()
      WHERE id = ${cid} AND workspace_id = ${wid}
      RETURNING cookie_checked_at;
    `;
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    return { ok: true, cookieCheckedAt: toAuthIsoOrNull(row?.cookie_checked_at) };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[auth-session-guard] Failed to persist expired cookie_health for ws=${wid} cookie=${cid}:`, redactSecrets(err?.message || String(err)));
    return { ok: false, transient: true, cookieCheckedAt: null };
  }
}

export async function persistVaultCookieValidSql(sql, workspaceId, cookieIdOrSource) {
  const { wid, cid } = resolveVaultCookieTarget(workspaceId, cookieIdOrSource);
  if (typeof sql !== 'function' || !wid || !cid) return;
  try {
    await sql`
      UPDATE workspace_cookie_pool
      SET cookie_health = 'valid',
          cookie_checked_at = NOW(),
          cookie_last_error = NULL,
          updated_at = NOW()
      WHERE id = ${cid} AND workspace_id = ${wid} AND cookie_health = 'untested';
    `;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[auth-session-guard] Failed to persist valid cookie_health for ws=${wid} cookie=${cid}:`, redactSecrets(err?.message || String(err)));
  }
}

export async function refreshVaultCookieCheckedAtSql(sql, workspaceId, cookieIdOrSource) {
  const { wid, cid } = resolveVaultCookieTarget(workspaceId, cookieIdOrSource);
  if (typeof sql !== 'function' || !wid || !cid) return { ok: false, skipped: true, updated: false, cookieCheckedAt: null };
  try {
    const rows = await sql`
      UPDATE workspace_cookie_pool
      SET cookie_checked_at = NOW(), cookie_last_error = NULL, updated_at = NOW()
      WHERE id = ${cid} AND workspace_id = ${wid} AND cookie_health = 'valid'
      RETURNING cookie_checked_at;
    `;
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    return { ok: true, updated: Boolean(row), cookieCheckedAt: toAuthIsoOrNull(row?.cookie_checked_at) };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[auth-session-guard] Failed to refresh valid cookie_checked_at for ws=${wid} cookie=${cid}:`, redactSecrets(err?.message || String(err)));
    return { ok: false, transient: true, updated: false, cookieCheckedAt: null };
  }
}

/**
 * Batched UTC daily telemetry flush strictly `WHERE id = $cookieId` (splitting HOT writes across `K` rows).
 * Accepts `{ cookieId, cookieSource, requests }` or `{ byCookieId: Map | Record }`.
 */
export async function flushAuthTelemetryDelta(sql, workspaceId, delta = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !wid || !delta || typeof delta !== 'object') return 0;

  const rawPairs = delta.byCookieId instanceof Map
    ? delta.byCookieId.entries()
    : (delta.byCookieId && typeof delta.byCookieId === 'object' ? Object.entries(delta.byCookieId) : null);
  const entries = [];
  if (rawPairs) {
    for (const [k, v] of rawPairs) {
      const cid = parseStrictPositiveInt(k);
      const n = clampAuthInt(v, 0, 0, 100_000);
      if (cid && n > 0) entries.push([cid, n]);
    }
  } else {
    const cid = resolvePoolCookieId(delta.cookieId, delta.cookieSource);
    const n = clampAuthInt(delta.requests, 0, 0, 100_000);
    if (cid && n > 0) entries.push([cid, n]);
  }
  if (entries.length === 0) return 0;

  let flushed = 0;
  for (const [cid, n] of entries) {
    try {
      await sql`
        UPDATE workspace_cookie_pool
        SET auth_daily_requests = CASE
              WHEN auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date THEN auth_daily_requests + ${n}
              ELSE ${n}
            END,
            auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date
        WHERE id = ${cid} AND workspace_id = ${wid};
      `;
      flushed += n;
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[auth-session-guard] Telemetry flush failed for ws=${wid} cookie=${cid}:`, redactSecrets(err?.message || String(err)));
    }
  }
  return flushed;
}

/**
 * Persists a per-cookie short (60-120s) cooldown valve strictly `WHERE id = $cookieId`.
 */
export async function recordCooldownSql(sql, wid, {
  cookieId = null, cookieSource = '', status = 429,
  retryAfterSec = DEFAULT_COOLDOWN_SEC, maxCooldownSec = AUTH_COOLDOWN_MAX_SEC, reason = ''
} = {}) {
  const safeWid = parseStrictPositiveInt(wid);
  const cid = resolvePoolCookieId(cookieId, cookieSource);
  if (typeof sql !== 'function' || !safeWid || !cid) return { ok: false, skipped: true };
  const safeSec = clampCooldownSec(retryAfterSec, { maxCooldownSec });
  const safeStatus = clampAuthInt(status, 429, 400, 599);
  const safeReason = redactSecrets(String(reason || `HTTP_${safeStatus}_AUTH_COOLDOWN`)).slice(0, 128);
  try {
    const rows = await sql`
      UPDATE workspace_cookie_pool
      SET auth_cooldown_until = GREATEST(COALESCE(auth_cooldown_until, NOW()), NOW() + (${safeSec} * INTERVAL '1 second')),
          updated_at = NOW()
      WHERE id = ${cid} AND workspace_id = ${safeWid}
      RETURNING id, auth_cooldown_until;
    `;
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    return {
      ok: true, cookieId: cid, status: safeStatus, retryAfterSec: safeSec, reason: safeReason,
      cooldownUntil: toAuthIsoOrNull(row?.auth_cooldown_until) || new Date(Date.now() + safeSec * 1000).toISOString()
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[auth-session-guard] Cooldown update failed for ws=${safeWid} cookie=${cid}:`, redactSecrets(err?.message || String(err)));
    return { ok: false, transient: true, cookieId: cid };
  }
}
