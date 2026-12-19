/**
 * src/modules/workspaces/auth-session-guard.mjs
 *
 * Layer-3 Lease-Free Zone-A Auth Session Guard (Decision 1A parallel mode & 3A batched telemetry):
 * - Zero lease serialization: every shard/worker runs Zone-A bursts in parallel.
 * - Short global 60-120s `auth_cooldown_until` safety valve, persisted ONLY on an explicit
 *   `Retry-After` or `>= 2` consecutive HTTP 429s; shared guard re-checked every `guardTtlMs = 15_000`.
 * - Batched `flushAuthTelemetryDelta` (every 20 requests / 10s + `finally`) instead of per-request UPDATEs.
 * - 401 / 3x412 vault `cookie_health = 'expired'` detection.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import {
  UNHEALTHY_COOKIE_STATES,
  isVaultSource,
  clampCooldownSec,
  toAuthTsMs,
  toAuthIsoOrNull,
  resolveTodayDailyRequests,
  formatGuardStateRow,
  fetchAuthGuardRowSql,
  persistVaultCookieExpiredSql,
  persistVaultCookieValidSql,
  flushAuthTelemetryDelta,
  recordCooldownSql
} from './auth-session-sql.mjs';

const TELEMETRY_FLUSH_EVERY_REQUESTS = 20;
const TELEMETRY_FLUSH_EVERY_MS = 10_000;
const CONSECUTIVE_429_COOLDOWN_THRESHOLD = 2;

/**
 * Derives read-only Zone-A Guard telemetry (`0` secret/cookie bytes) from `workspace_settings`.
 * Shape (WORKSPACE_SETTINGS_200_SCHEMA.zone_a_guard):
 * `{ daily_requests:int, daily_date:string|null, cooldown_until:string|null, is_cooling_down:bool, parallel_mode:true }`
 */
export function buildZoneAGuardTelemetry(row = null, { nowMs = Date.now() } = {}) {
  const { dailyDate, dailyRequests } = resolveTodayDailyRequests(row, nowMs);
  const cooldownMs = row ? toAuthTsMs(row.auth_cooldown_until) : 0;
  return {
    daily_requests: dailyRequests,
    daily_date: dailyDate,
    cooldown_until: row ? toAuthIsoOrNull(row.auth_cooldown_until) : null,
    is_cooling_down: cooldownMs > nowMs,
    parallel_mode: true
  };
}

/**
 * Reads the live Zone-A guard state:
 * `{ workspaceId, rowFound, cookieHealth, cooldownUntil, cooldownActive, cooldownRemainingSec, dailyDate, dailyRequests }`.
 */
export async function getWorkspaceAuthGuardState(sql, workspaceId, { nowMs = Date.now() } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || typeof sql !== 'function') return formatGuardStateRow(wid || 0, null, nowMs);
  return formatGuardStateRow(wid, await fetchAuthGuardRowSql(sql, wid), nowMs);
}

/**
 * Persists the global 60-120s cooldown valve. Returns `{ ok, status, retryAfterSec, reason, cooldownUntil }`.
 */
export async function recordWorkspaceAuthCooldown(sql, workspaceId, opts = {}) {
  return recordCooldownSql(sql, parseStrictPositiveInt(workspaceId), opts);
}

export const persistVaultCookieExpired = persistVaultCookieExpiredSql;
export const persistVaultCookieValid = persistVaultCookieValidSql;
export { flushAuthTelemetryDelta };

const hasExplicitRetryAfter = (raw) => raw !== undefined && raw !== null && String(raw).trim() !== '';

/**
 * Per-process Zone-A auth hooks consumed by `pinterestFetch` (`src/core/pinterest/client.mjs`).
 * Returns `{ getState, beforeAuthRequest, onAuthSuccess, onAuthFailure, onAuthExpired, onAuthCooldown, flushTelemetry }`.
 * Callers MUST `await hooks.flushTelemetry()` in `finally`.
 */
export function createWorkspacePinterestAuthHooks({
  sql = null, workspaceId = null, cookieSource = '', authState = null, checkSharedGuard = true, guardTtlMs = 15_000
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const src = typeof cookieSource === 'string' ? cookieSource.trim() : '';
  const isVault = isVaultSource(src);
  const state = authState || {};
  Object.assign(state, {
    degraded: Boolean(state.degraded), degradedReason: state.degradedReason || null,
    consecutive412Count: Number(state.consecutive412Count || 0), consecutive429Count: Number(state.consecutive429Count || 0),
    expiredPersisted: Boolean(state.expiredPersisted), validatedPersisted: Boolean(state.validatedPersisted),
    cooldownUntilMs: Number(state.cooldownUntilMs || 0), guardCheckedAt: Number(state.guardCheckedAt || 0),
    pendingRequests: Number(state.pendingRequests || 0), lastFlushAt: Number(state.lastFlushAt || Date.now())
  });

  const flushTelemetry = async () => {
    const pending = state.pendingRequests;
    state.pendingRequests = 0;
    state.lastFlushAt = Date.now();
    if (!isVault || pending <= 0) return 0;
    return flushAuthTelemetryDelta(sql, wid, { requests: pending });
  };

  const markExpired = async (reason) => {
    if (state.expiredPersisted) return;
    state.expiredPersisted = true;
    await persistVaultCookieExpiredSql(sql, wid, src, reason);
  };

  const onAuthCooldown = async ({ status = 429, retryAfterSec, retryAfter, reason = 'auth_rate_limit' } = {}) => {
    const code = Number(status) || 429;
    const explicit = hasExplicitRetryAfter(retryAfter);
    if (code === 429) state.consecutive429Count += 1;
    const safeSec = clampCooldownSec(retryAfterSec);
    if (!explicit && state.consecutive429Count < CONSECUTIVE_429_COOLDOWN_THRESHOLD) {
      return { persisted: false, triggered: false, retryAfterSec: safeSec };
    }
    state.cooldownUntilMs = Math.max(state.cooldownUntilMs, Date.now() + safeSec * 1000);
    if (!isVault) return { persisted: false, triggered: true, retryAfterSec: safeSec };
    const out = await recordCooldownSql(sql, wid, { status: code, retryAfterSec: safeSec, reason });
    return { persisted: Boolean(out?.ok), triggered: true, retryAfterSec: safeSec, cooldownUntil: out?.cooldownUntil || null };
  };

  return {
    getState: () => state,
    async beforeAuthRequest() {
      const now = Date.now();
      if (state.degraded) return { blocked: true, status: 412, reason: state.degradedReason || 'AUTH_SESSION_EXPIRED_412' };
      if (state.cooldownUntilMs > now) return { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE' };
      if (checkSharedGuard && typeof sql === 'function' && wid && isVault && (now - state.guardCheckedAt) >= guardTtlMs) {
        state.guardCheckedAt = now;
        let r = null;
        try { r = await fetchAuthGuardRowSql(sql, wid); } catch (err) { if (isFatalPgSqlError(err)) throw err; }
        if (r) {
          if (UNHEALTHY_COOKIE_STATES.has(String(r.cookie_health || '').trim().toLowerCase())) {
            state.degraded = true; state.degradedReason = 'VAULT_EXPIRED';
            return { blocked: true, status: 412, reason: 'AUTH_SESSION_EXPIRED_412' };
          }
          const cdMs = toAuthTsMs(r.auth_cooldown_until);
          if (cdMs > now) { state.cooldownUntilMs = cdMs; return { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE' }; }
        }
      }
      return { blocked: false };
    },
    async onAuthSuccess() {
      state.consecutive412Count = 0;
      state.consecutive429Count = 0;
      if (!state.validatedPersisted) { state.validatedPersisted = true; await persistVaultCookieValidSql(sql, wid, src); }
      if (isVault) {
        state.pendingRequests += 1;
        if (state.pendingRequests >= TELEMETRY_FLUSH_EVERY_REQUESTS || (Date.now() - state.lastFlushAt) >= TELEMETRY_FLUSH_EVERY_MS) {
          await flushTelemetry();
        }
      }
    },
    async onAuthFailure({ status }) {
      if (Number(status) !== 412) return { handledExpiry: false };
      state.consecutive412Count += 1;
      if (state.consecutive412Count >= 3) {
        state.degraded = true; state.degradedReason = 'HTTP_412';
        await markExpired('HTTP 412 login required (3 consecutive)');
        return { handledExpiry: true };
      }
      return { handledExpiry: false };
    },
    async onAuthExpired({ reason } = {}) {
      state.degraded = true; state.degradedReason = reason || 'HTTP_401';
      await markExpired(reason || 'HTTP 401 session expired');
    },
    onAuthCooldown,
    flushTelemetry
  };
}

/**
 * Lease-free Zone-A session scope: fail-fast guard check (unhealthy vault cookie / active cooldown),
 * runs `fn(ctx)` in parallel with every other shard, and always flushes batched telemetry in `finally`.
 * `ctx = { workspaceId, cookieHealth, dailyRequests, authHooks, reportCooldown, markExpired, markValid }`.
 * Blocked: `{ ok:false, blocked:true, reason:'invalid_args'|'cookie_unhealthy'|'cooldown_active', cookieHealth?, cooldownUntil? }`.
 */
export async function runWorkspaceAuthSession(sql, workspaceId, fn, {
  cookieSource = '',
  authHooks: existingAuthHooks = null,
  authState = null
} = {}) {
  if (typeof fn !== 'function') throw new TypeError('runWorkspaceAuthSession requires a callback function.');
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || typeof sql !== 'function') return { ok: false, blocked: true, reason: 'invalid_args' };
  const guard = await getWorkspaceAuthGuardState(sql, wid);
  if (guard.cookieHealth && UNHEALTHY_COOKIE_STATES.has(guard.cookieHealth)) {
    return { ok: false, blocked: true, reason: 'cookie_unhealthy', cookieHealth: guard.cookieHealth };
  }
  if (guard.cooldownActive) return { ok: false, blocked: true, reason: 'cooldown_active', cooldownUntil: guard.cooldownUntil };
  const src = cookieSource || `workspace:${wid}:pinterest_cookie_enc`;
  const authHooks = (existingAuthHooks && typeof existingAuthHooks.onAuthCooldown === 'function' && typeof existingAuthHooks.flushTelemetry === 'function')
    ? existingAuthHooks
    : createWorkspacePinterestAuthHooks({ sql, workspaceId: wid, cookieSource: src, authState });
  try {
    return await fn({
      workspaceId: wid, cookieHealth: guard.cookieHealth, dailyRequests: guard.dailyRequests, authHooks,
      reportCooldown: (cdOpts) => authHooks.onAuthCooldown(cdOpts),
      markExpired: (msg) => persistVaultCookieExpiredSql(sql, wid, src, msg),
      markValid: () => persistVaultCookieValidSql(sql, wid, src)
    });
  } catch (err) {
    if (Number(err?.httpStatus ?? err?.status ?? 0) === 429 && !err?._authCooldownRecorded) {
      if (err && typeof err === 'object') err._authCooldownRecorded = true;
      await authHooks.onAuthCooldown({ status: 429, retryAfterSec: err?.retryAfterSec, retryAfter: err?.retryAfter, reason: 'zone_a_burst_429' });
    }
    throw err;
  } finally {
    await authHooks.flushTelemetry();
  }
}
