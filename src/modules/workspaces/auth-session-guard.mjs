/**
 * src/modules/workspaces/auth-session-guard.mjs
 *
 * Layer-3 Thin Delegation Facade over `createCookiePoolSession` (`cookie-pool-session.mjs`):
 * Zero duplicated 412/429/cooldown state-machine logic; preserves all exported contracts (`<= 418 NL`).
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { DEFAULT_GUARD_TTL_MS } from '../../lib/cookie-runtime-policy.mjs';
import {
  UNHEALTHY_COOKIE_STATES,
  buildPoolCookieSource,
  resolvePoolCookieId,
  aggregatePoolGuardTelemetry,
  buildZoneAGuardTelemetry,
  fetchAuthGuardPoolRowsSql,
  persistVaultCookieExpiredSql,
  persistVaultCookieValidSql,
  flushAuthTelemetryDelta,
  recordCooldownSql
} from './auth-session-sql.mjs';
import { DEFAULT_VALID_REFRESH_INTERVAL_MS } from './cookie-state-machine.mjs';
import { createCookiePoolSession, createShardCookiePoolSession } from './cookie-pool-session.mjs';

export {
  buildZoneAGuardTelemetry,
  flushAuthTelemetryDelta,
  createShardCookiePoolSession
};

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
    cookieCheckedAt: agg.cookieCheckedAt,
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
 * Persists a per-cookie cooldown valve strictly `WHERE id = $cookieId`.
 */
export async function recordWorkspaceAuthCooldown(sql, workspaceId, opts = {}) {
  return recordCooldownSql(sql, parseStrictPositiveInt(workspaceId), opts);
}

/**
 * Per-cookie Zone-A auth hooks delegating directly to the unified `createCookiePoolSession` runtime.
 */
export function createWorkspacePinterestAuthHooks({
  sql = null,
  workspaceId = null,
  cookieId = null,
  cookieSource = '',
  cookieHealth = null,
  cookieCheckedAt = undefined,
  authState = null,
  checkSharedGuard = true,
  guardTtlMs = DEFAULT_GUARD_TTL_MS,
  validRefreshIntervalMs = DEFAULT_VALID_REFRESH_INTERVAL_MS,
  nowFn = null
} = {}) {
  const session = createCookiePoolSession(sql, workspaceId, {
    cookieId,
    cookieSource,
    cookieHealth,
    cookieCheckedAt,
    authState,
    checkSharedGuard,
    guardTtlMs,
    validRefreshIntervalMs,
    nowFn,
    standalone: true
  });
  return session.createAuthHooks();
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
    : createWorkspacePinterestAuthHooks({
        sql, workspaceId: wid, cookieId: cid, cookieSource: src,
        cookieHealth: guard.cookieHealth, cookieCheckedAt: guard.cookieCheckedAt, authState
      });
  try {
    return await fn({
      workspaceId: wid, cookieId: cid, cookieSource: src,
      cookieHealth: guard.cookieHealth, dailyRequests: guard.dailyRequests, authHooks,
      reportCooldown: (cdOpts) => authHooks.onAuthCooldown(cdOpts),
      markExpired: (msg) => persistVaultCookieExpiredSql(sql, wid, cid || src, msg),
      markValid: () => persistVaultCookieValidSql(sql, wid, cid || src)
    });
  } catch (err) {
    const errStatus = Number(err?.httpStatus ?? err?.status ?? 0);
    const isRateLimitErr = errStatus === 429 || (errStatus === 403 && Boolean(err?.retryAfter || err?.rateLimited));
    if (isRateLimitErr && !err?._authCooldownRecorded) {
      if (err && typeof err === 'object') err._authCooldownRecorded = true;
      await authHooks.onAuthCooldown({
        status: errStatus, retryAfterSec: err?.retryAfterSec, retryAfter: err?.retryAfter,
        reason: errStatus === 403 ? 'zone_a_burst_403' : 'zone_a_burst_429'
      });
    }
    throw err;
  } finally {
    await authHooks.flushTelemetry();
  }
}
