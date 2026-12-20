/**
 * src/modules/workspaces/auth-session-guard.mjs
 *
 * Layer-3 Lock-Free Multi-Cookie Zone-A Auth Session Guard (`workspace_cookie_pool`):
 * - Per-cookie auth hooks (`createWorkspacePinterestAuthHooks`), single-cookie session scope
 *   (`runWorkspaceAuthSession`), pool guard state (`getWorkspaceAuthGuardState`), and re-exported
 *   `createShardCookiePoolSession` (`./cookie-pool-session.mjs`).
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import {
  UNHEALTHY_COOKIE_STATES,
  buildPoolCookieSource,
  resolvePoolCookieId,
  isVaultSource,
  clampCooldownSec,
  toAuthTsMs,
  aggregatePoolGuardTelemetry,
  buildZoneAGuardTelemetry,
  fetchSingleCookieHealthSql,
  fetchAuthGuardPoolRowsSql,
  persistVaultCookieExpiredSql,
  persistVaultCookieValidSql,
  flushAuthTelemetryDelta,
  recordCooldownSql
} from './auth-session-sql.mjs';
import { createShardCookiePoolSession } from './cookie-pool-session.mjs';

const TELEMETRY_FLUSH_EVERY_REQUESTS = 20;
const TELEMETRY_FLUSH_EVERY_MS = 10_000;
const CONSECUTIVE_429_COOLDOWN_THRESHOLD = 2;
const DEFAULT_GUARD_TTL_MS = 15_000;

const hasExplicitRetryAfter = (raw) => raw !== undefined && raw !== null && String(raw).trim() !== '';

export {
  buildZoneAGuardTelemetry,
  flushAuthTelemetryDelta,
  createShardCookiePoolSession
};
export const persistVaultCookieExpired = persistVaultCookieExpiredSql;
export const persistVaultCookieValid = persistVaultCookieValidSql;

/**
 * Reads live Zone-A guard state from `workspace_cookie_pool` (aggregate or single cookie).
 */
export async function getWorkspaceAuthGuardState(sql, workspaceId, { cookieId = null, nowMs = Date.now() } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const cid = parseStrictPositiveInt(cookieId);
  if (!wid || typeof sql !== 'function') {
    const empty = aggregatePoolGuardTelemetry([], { nowMs });
    return {
      workspaceId: wid || 0, cookieId: cid, rowFound: false, cookieHealth: null,
      cooldownUntil: null, cooldownActive: false, cooldownRemainingSec: 0,
      dailyDate: null, dailyRequests: 0,
      poolSize: empty.poolSize, enabledCount: 0, healthyCount: 0, coolingCount: 0, expiredCount: 0
    };
  }
  const rows = await fetchAuthGuardPoolRowsSql(sql, wid, { cookieId: cid });
  const agg = aggregatePoolGuardTelemetry(rows, { nowMs });
  return {
    workspaceId: wid,
    cookieId: cid,
    rowFound: agg.rowFound,
    cookieHealth: agg.rowFound ? agg.cookieHealth : null,
    cooldownUntil: agg.cooldownUntil,
    cooldownActive: agg.isCoolingDown,
    cooldownRemainingSec: agg.cooldownRemainingSec,
    dailyDate: agg.dailyDate,
    dailyRequests: agg.dailyRequests,
    poolSize: agg.poolSize,
    enabledCount: agg.enabledCount,
    healthyCount: agg.healthyCount,
    coolingCount: agg.coolingCount,
    expiredCount: agg.expiredCount
  };
}

/**
 * Persists a per-cookie short (60-120s) cooldown valve strictly `WHERE id = $cookieId`.
 */
export async function recordWorkspaceAuthCooldown(sql, workspaceId, opts = {}) {
  return recordCooldownSql(sql, parseStrictPositiveInt(workspaceId), opts);
}

/**
 * Per-cookie Zone-A auth hooks consumed by `pinterestFetch` (`src/core/pinterest/client.mjs`).
 * Mutates strictly `WHERE id = $cookieId` in `workspace_cookie_pool`.
 */
export function createWorkspacePinterestAuthHooks({
  sql = null,
  workspaceId = null,
  cookieId = null,
  cookieSource = '',
  authState = null,
  checkSharedGuard = true,
  guardTtlMs = DEFAULT_GUARD_TTL_MS
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const src = typeof cookieSource === 'string' ? cookieSource.trim() : '';
  const cid = resolvePoolCookieId(cookieId, src);
  const effectiveSrc = cid && wid ? buildPoolCookieSource(wid, cid) : src;
  const isVault = Boolean(cid && wid) || isVaultSource(effectiveSrc);
  const state = authState || {};
  Object.assign(state, {
    cookieId: cid || state.cookieId || null,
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
    if (!isVault || pending <= 0 || !cid) return 0;
    return flushAuthTelemetryDelta(sql, wid, { cookieId: cid, requests: pending });
  };

  const markExpired = async (reason) => {
    if (state.expiredPersisted) return;
    state.expiredPersisted = true;
    await persistVaultCookieExpiredSql(sql, wid, cid || effectiveSrc, reason);
  };

  const onAuthCooldown = async ({ status = 429, retryAfterSec, retryAfter, reason = 'auth_rate_limit' } = {}) => {
    const code = Number(status) || 429;
    const explicit = hasExplicitRetryAfter(retryAfter);
    if (code === 429) state.consecutive429Count += 1;
    const safeSec = clampCooldownSec(retryAfterSec);
    if (!explicit && state.consecutive429Count < CONSECUTIVE_429_COOLDOWN_THRESHOLD) {
      return { persisted: false, triggered: false, retryAfterSec: safeSec, cookieId: cid };
    }
    state.cooldownUntilMs = Math.max(state.cooldownUntilMs, Date.now() + safeSec * 1000);
    if (!isVault || !cid) return { persisted: false, triggered: true, retryAfterSec: safeSec, cookieId: cid };
    const out = await recordCooldownSql(sql, wid, { cookieId: cid, status: code, retryAfterSec: safeSec, reason });
    return { persisted: Boolean(out?.ok), triggered: true, retryAfterSec: safeSec, cooldownUntil: out?.cooldownUntil || null, cookieId: cid };
  };

  return {
    getState: () => state,
    async beforeAuthRequest() {
      const now = Date.now();
      if (state.degraded) return { blocked: true, status: 412, reason: state.degradedReason || 'AUTH_SESSION_EXPIRED_412', cookieId: cid };
      if (state.cooldownUntilMs > now) return { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE', cookieId: cid };
      if (checkSharedGuard && typeof sql === 'function' && wid && cid && (now - state.guardCheckedAt) >= guardTtlMs) {
        state.guardCheckedAt = now;
        let r = null;
        try { r = await fetchSingleCookieHealthSql(sql, wid, cid); } catch (err) { if (isFatalPgSqlError(err)) throw err; }
        if (r) {
          if (r.is_enabled === false || UNHEALTHY_COOKIE_STATES.has(String(r.cookie_health || '').trim().toLowerCase())) {
            state.degraded = true; state.degradedReason = r.is_enabled === false ? 'COOKIE_DISABLED' : 'VAULT_EXPIRED';
            return { blocked: true, status: 412, reason: 'AUTH_SESSION_EXPIRED_412', cookieId: cid };
          }
          const cdMs = toAuthTsMs(r.auth_cooldown_until);
          if (cdMs > now) { state.cooldownUntilMs = cdMs; return { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE', cookieId: cid }; }
        }
      }
      return { blocked: false, cookieId: cid };
    },
    async onAuthSuccess() {
      state.consecutive412Count = 0;
      state.consecutive429Count = 0;
      if (!state.validatedPersisted && cid) {
        state.validatedPersisted = true;
        await persistVaultCookieValidSql(sql, wid, cid);
      }
      if (isVault && cid) {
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
 * Lock-free Zone-A session scope for single-cookie interactive/preview callers.
 */
export async function runWorkspaceAuthSession(sql, workspaceId, fn, {
  cookieId = null,
  cookieSource = '',
  authHooks: existingAuthHooks = null,
  authState = null
} = {}) {
  if (typeof fn !== 'function') throw new TypeError('runWorkspaceAuthSession requires a callback function.');
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || typeof sql !== 'function') return { ok: false, blocked: true, reason: 'invalid_args' };
  const cid = resolvePoolCookieId(cookieId, cookieSource);
  const guard = await getWorkspaceAuthGuardState(sql, wid, { cookieId: cid });
  if (guard.cookieHealth && UNHEALTHY_COOKIE_STATES.has(guard.cookieHealth)) {
    return { ok: false, blocked: true, reason: 'cookie_unhealthy', cookieHealth: guard.cookieHealth };
  }
  if (guard.cooldownActive) return { ok: false, blocked: true, reason: 'cooldown_active', cooldownUntil: guard.cooldownUntil };
  const src = cid ? buildPoolCookieSource(wid, cid) : String(cookieSource || '').trim();
  const authHooks = (existingAuthHooks && typeof existingAuthHooks.onAuthCooldown === 'function' && typeof existingAuthHooks.flushTelemetry === 'function')
    ? existingAuthHooks
    : createWorkspacePinterestAuthHooks({ sql, workspaceId: wid, cookieId: cid, cookieSource: src, authState });
  try {
    return await fn({
      workspaceId: wid, cookieId: cid, cookieSource: src,
      cookieHealth: guard.cookieHealth, dailyRequests: guard.dailyRequests, authHooks,
      reportCooldown: (cdOpts) => authHooks.onAuthCooldown(cdOpts),
      markExpired: (msg) => persistVaultCookieExpiredSql(sql, wid, cid || src, msg),
      markValid: () => persistVaultCookieValidSql(sql, wid, cid || src)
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
