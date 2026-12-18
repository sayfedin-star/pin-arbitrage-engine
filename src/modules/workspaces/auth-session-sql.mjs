/**
 * src/modules/workspaces/auth-session-sql.mjs
 *
 * Layer-3 PG16 HOT-column SQL primitives for Zone-A Auth Session Guard & Lease (`< 240 LOC`).
 * Consumed exclusively by `src/modules/workspaces/auth-session-guard.mjs`.
 */

import { toTimestampMs as parseTsMs } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';

export const DEFAULT_MAX_DAILY_REQUESTS = 1200;
const DEFAULT_COOLDOWN_SEC = 180;
export const UNHEALTHY_COOKIE_STATES = new Set(['expired', 'missing', 'decrypt_failed']);

export const isVaultSource = (src) => String(src || '').trim().startsWith('workspace:');

export function clampAuthInt(raw, fallback, min, max) {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

export function isMissingAuthGuardColumnError(err) {
  const code = String(err?.code || err?.sqlState || '').trim();
  const msg = String(err?.message || '');
  return (code === '42703' || !code)
    && /column\s+"?auth_(?:lease_owner|lease_until|cooldown_until|daily_date|daily_requests)"?\s+does not exist/i.test(msg);
}

export function isPgProgrammingError(err) {
  return isFatalPgSqlError(err) && !isMissingAuthGuardColumnError(err);
}

export function toAuthTsMs(raw) {
  const ms = parseTsMs(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

export function toAuthIsoOrNull(raw) {
  const ms = toAuthTsMs(raw);
  return ms > 0 ? new Date(ms).toISOString() : null;
}

export function toAuthDateStrOrNull(raw) {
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

export function formatGuardStateRow(wid, row, nowMs) {
  if (!row || typeof row !== 'object') {
    return {
      workspaceId: wid, rowFound: false, cookieHealth: null, leaseOwner: null, leaseUntil: null,
      leaseActive: false, cooldownUntil: null, cooldownActive: false, cooldownRemainingSec: 0,
      dailyDate: null, dailyRequests: 0, degraded: false
    };
  }
  const leaseUntilMs = toAuthTsMs(row.auth_lease_until);
  const cooldownUntilMs = toAuthTsMs(row.auth_cooldown_until);
  const dailyDateStr = toAuthDateStrOrNull(row.auth_daily_date);
  const isTodayUtc = dailyDateStr === new Date(nowMs).toISOString().slice(0, 10);
  const rawDaily = Number(row.auth_daily_requests);
  const dailyRequests = isTodayUtc && Number.isFinite(rawDaily) && rawDaily > 0 ? Math.floor(rawDaily) : 0;
  return {
    workspaceId: wid, rowFound: true,
    cookieHealth: row.cookie_health ? String(row.cookie_health).trim().toLowerCase() : null,
    leaseOwner: row.auth_lease_owner ? String(row.auth_lease_owner) : null,
    leaseUntil: toAuthIsoOrNull(row.auth_lease_until),
    leaseActive: Boolean(row.auth_lease_owner && leaseUntilMs > nowMs),
    cooldownUntil: toAuthIsoOrNull(row.auth_cooldown_until),
    cooldownActive: Boolean(cooldownUntilMs > nowMs),
    cooldownRemainingSec: cooldownUntilMs > nowMs ? Math.ceil((cooldownUntilMs - nowMs) / 1000) : 0,
    dailyDate: dailyDateStr, dailyRequests, degraded: false
  };
}

export async function fetchAuthGuardRowSql(sql, wid) {
  const rows = await sql`
    SELECT cookie_health, auth_lease_owner, auth_lease_until, auth_cooldown_until, auth_daily_date, auth_daily_requests
    FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;
  `;
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

export async function fetchSharedGuardHealthSql(sql, wid) {
  const rows = await sql`
    SELECT cookie_health, auth_cooldown_until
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
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[auth-session-guard] Failed to persist expired cookie_health for ws=${wid}:`, redactSecrets(err?.message || String(err)));
  }
}

export async function persistVaultCookieValidSql(sql, workspaceId, cookieSource) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !wid || !isVaultSource(cookieSource)) return;
  try {
    await sql`UPDATE workspace_settings SET cookie_health = 'valid', cookie_checked_at = NOW(), cookie_last_error = NULL, updated_at = NOW() WHERE workspace_id = ${wid} AND cookie_health IN ('untested', 'expired');`;
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[auth-session-guard] Failed to persist valid cookie_health for ws=${wid}:`, redactSecrets(err?.message || String(err)));
  }
}

export async function recordAuthRequestSql(sql, wid, count = 1) {
  if (typeof sql !== 'function' || !wid) return;
  const c = clampAuthInt(count, 1, 1, 1000);
  try {
    await sql`
      UPDATE workspace_settings
      SET auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date,
          auth_daily_requests = CASE WHEN auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date THEN COALESCE(auth_daily_requests, 0) + ${c} ELSE ${c} END,
          updated_at = NOW()
      WHERE workspace_id = ${wid};
    `;
  } catch (err) { if (isPgProgrammingError(err)) throw err; }
}

export async function recordCooldownAndReleaseSql(sql, wid, { status = 429, retryAfterSec = DEFAULT_COOLDOWN_SEC, reason = '' } = {}) {
  if (typeof sql !== 'function' || !wid) return { ok: false, skipped: true };
  const safeSec = clampAuthInt(retryAfterSec, DEFAULT_COOLDOWN_SEC, 15, 3600);
  const safeStatus = clampAuthInt(status, 429, 400, 599);
  const safeReason = redactSecrets(String(reason || `HTTP_${safeStatus}_AUTH_COOLDOWN`)).slice(0, 128);
  try {
    const rows = await sql`
      UPDATE workspace_settings
      SET auth_cooldown_until = GREATEST(COALESCE(auth_cooldown_until, NOW()), NOW() + (${safeSec} * INTERVAL '1 second')),
          auth_lease_owner = NULL, auth_lease_until = NULL, updated_at = NOW()
      WHERE workspace_id = ${wid} RETURNING auth_cooldown_until;
    `;
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    return {
      ok: true, status: safeStatus, retryAfterSec: safeSec, reason: safeReason,
      cooldownUntil: toAuthIsoOrNull(row?.auth_cooldown_until) || new Date(Date.now() + safeSec * 1000).toISOString()
    };
  } catch (err) {
    if (isMissingAuthGuardColumnError(err)) return { ok: false, degraded: true, missingColumns: true };
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[auth-session-guard] Cooldown update failed for ws=${wid}:`, redactSecrets(err?.message || String(err)));
    return { ok: false, transient: true };
  }
}

export async function tryAcquireLeaseOnceSql(sql, wid, safeOwner, safeTtlSec, safeMaxDaily) {
  try {
    const rows = await sql`
      UPDATE workspace_settings
      SET auth_lease_owner = ${safeOwner},
          auth_lease_until = NOW() + (${safeTtlSec} * INTERVAL '1 second'),
          auth_daily_date = CASE WHEN auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date THEN auth_daily_date ELSE (NOW() AT TIME ZONE 'UTC')::date END,
          auth_daily_requests = CASE WHEN auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date THEN COALESCE(auth_daily_requests, 0) ELSE 0 END,
          updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND COALESCE(cookie_health, 'untested') NOT IN ('expired', 'missing', 'decrypt_failed')
        AND (auth_cooldown_until IS NULL OR auth_cooldown_until <= NOW())
        AND (auth_daily_date IS DISTINCT FROM (NOW() AT TIME ZONE 'UTC')::date OR COALESCE(auth_daily_requests, 0) < ${safeMaxDaily})
        AND (auth_lease_owner IS NULL OR auth_lease_owner = ${safeOwner} OR auth_lease_until IS NULL OR auth_lease_until <= NOW())
      RETURNING cookie_health, auth_lease_owner, auth_lease_until, auth_cooldown_until, auth_daily_date, auth_daily_requests;
    `;
    const acq = Array.isArray(rows) && rows[0] ? rows[0] : null;
    if (acq) return { acquired: true, degraded: false, reason: 'acquired', cookieHealth: acq.cookie_health || null, dailyRequests: Number(acq.auth_daily_requests || 0) };
    const row = await fetchAuthGuardRowSql(sql, wid);
    if (!row) return { acquired: true, degraded: true, reason: 'no_settings_row' };
    const state = formatGuardStateRow(wid, row, Date.now());
    if (state.cookieHealth && UNHEALTHY_COOKIE_STATES.has(state.cookieHealth)) return { acquired: false, fastExit: true, reason: 'cookie_unhealthy', cookieHealth: state.cookieHealth };
    if (state.cooldownActive) return { acquired: false, fastExit: true, reason: 'cooldown_active', cooldownUntil: state.cooldownUntil };
    if (state.dailyRequests >= safeMaxDaily) return { acquired: false, fastExit: true, reason: 'daily_budget_exhausted', dailyRequests: state.dailyRequests };
    return { acquired: false, fastExit: false, reason: 'lease_busy', leaseOwner: state.leaseOwner };
  } catch (err) {
    if (isMissingAuthGuardColumnError(err)) return { acquired: true, degraded: true, reason: 'missing_columns' };
    throw err;
  }
}

export async function releaseLeaseOwnedSql(sql, wid, safeOwner) {
  try {
    await sql`
      UPDATE workspace_settings
      SET auth_lease_owner = NULL, auth_lease_until = NULL, updated_at = NOW()
      WHERE workspace_id = ${wid} AND auth_lease_owner = ${safeOwner};
    `;
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
  }
}
