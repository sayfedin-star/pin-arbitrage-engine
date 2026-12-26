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
  toAuthTsMs,
  aggregatePoolGuardTelemetry,
  buildZoneAGuardTelemetry,
  fetchSingleCookieHealthSql,
  fetchAuthGuardPoolRowsSql,
  persistVaultCookieExpiredSql,
  persistVaultCookieValidSql,
  refreshVaultCookieCheckedAtSql,
  flushAuthTelemetryDelta,
  recordCooldownSql
} from './auth-session-sql.mjs';
import {
  DEFAULT_GUARD_TTL_MS,
  DEFAULT_VALID_REFRESH_INTERVAL_MS,
  initCookieSlotState,
  evaluateCookieBeforeRequest,
  applyCookieRequestSentTransition,
  applyCookieSuccessTransition,
  applyCookieFailureTransition,
  applyCookieExpiredTransition,
  recordCookieExpiryPersisted,
  applyCookieCooldownTransition,
  reconcileCookieSlotWithDbRow
} from './cookie-state-machine.mjs';
import { createShardCookiePoolSession } from './cookie-pool-session.mjs';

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
  cookieHealth = null,
  cookieCheckedAt = undefined,
  authState = null,
  checkSharedGuard = true,
  guardTtlMs = DEFAULT_GUARD_TTL_MS,
  validRefreshIntervalMs = DEFAULT_VALID_REFRESH_INTERVAL_MS,
  nowFn = null
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const src = typeof cookieSource === 'string' ? cookieSource.trim() : '';
  const cid = resolvePoolCookieId(cookieId, src);
  const effectiveSrc = cid && wid ? buildPoolCookieSource(wid, cid) : src;
  const isVault = Boolean(cid && wid) || isVaultSource(effectiveSrc);
  const hasCustomNowFn = typeof nowFn === 'function';
  const effectiveNowFn = hasCustomNowFn ? nowFn : Date.now;
  const resolveNow = (rawNow) => (
    rawNow !== undefined && rawNow !== null && Number.isFinite(Number(rawNow)) ? Number(rawNow) : Number(effectiveNowFn())
  );
  const safeValidRefreshMs = Number.isFinite(Number(validRefreshIntervalMs)) && Number(validRefreshIntervalMs) > 0
    ? Number(validRefreshIntervalMs)
    : DEFAULT_VALID_REFRESH_INTERVAL_MS;
  const state = initCookieSlotState(authState || {}, {
    cookieId: cid || authState?.cookieId || null,
    ...(cookieHealth != null ? { health: cookieHealth } : {}),
    ...(cookieCheckedAt !== undefined ? { cookieCheckedAt } : {}),
    nowMs: resolveNow()
  });

  const flushTelemetry = async () => {
    const pending = state.pendingRequests;
    state.pendingRequests = 0;
    state.lastFlushAt = Date.now();
    if (!isVault || pending <= 0 || !cid) return 0;
    return flushAuthTelemetryDelta(sql, wid, { cookieId: cid, requests: pending });
  };

  const onAuthCooldown = async ({ status = 429, retryAfterSec, retryAfter, maxCooldownSec = undefined, url = '', reason = 'auth_rate_limit' } = {}) => {
    const res = applyCookieCooldownTransition(state, { status, retryAfterSec, retryAfter, maxCooldownSec, url });
    if (!res.triggered) {
      return { persisted: false, triggered: false, retryAfterSec: res.retryAfterSec, cookieId: cid };
    }
    if (!isVault || !cid) return { persisted: false, triggered: true, retryAfterSec: res.retryAfterSec, cookieId: cid };
    const out = await recordCooldownSql(sql, wid, { cookieId: cid, status: res.status, retryAfterSec: res.retryAfterSec, maxCooldownSec, reason });
    if (out?.cooldownUntil) state.cooldownUntilMs = Math.max(state.cooldownUntilMs, toAuthTsMs(out.cooldownUntil));
    return { persisted: Boolean(out?.ok), triggered: true, retryAfterSec: res.retryAfterSec, cooldownUntil: out?.cooldownUntil || null, cookieId: cid };
  };

  return {
    getState: () => state,
    checkLocalSlotReady: ({ nowMs = Date.now() } = {}) => {
      const now = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();
      const ev = evaluateCookieBeforeRequest(state, { nowMs: now });
      if (ev.blocked && ev.status === 429) {
        ev.retryAfterSec = Math.max(1, Math.ceil(Math.max(0, Number(state.cooldownUntilMs || 0) - now) / 1000));
      }
      return ev;
    },
    async beforeAuthRequest({ nowMs = Date.now() } = {}) {
      const now = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();
      if (checkSharedGuard && typeof sql === 'function' && wid && cid && (now - state.guardCheckedAt) >= guardTtlMs) {
        state.guardCheckedAt = now;
        let r = null;
        try { r = await fetchSingleCookieHealthSql(sql, wid, cid); } catch (err) { if (isFatalPgSqlError(err)) throw err; }
        if (r) reconcileCookieSlotWithDbRow(state, r, { nowMs: now, missingRowDisables: false });
      }
      return evaluateCookieBeforeRequest(state, { nowMs: now });
    },
    async onAuthRequestSent() {
      const res = applyCookieRequestSentTransition(state, { trackTelemetry: Boolean(isVault && cid) });
      if (res.shouldFlushTelemetry) await flushTelemetry();
    },
    async onAuthSuccess({ skipTelemetry = false, nowMs = undefined } = {}) {
      const now = resolveNow(nowMs);
      const res = applyCookieSuccessTransition(state, {
        nowMs: now,
        canPersistValid: Boolean(cid),
        trackTelemetry: Boolean(isVault && cid && !skipTelemetry),
        validRefreshIntervalMs: safeValidRefreshMs
      });
      if (res.shouldPersistValid) await persistVaultCookieValidSql(sql, wid, cid);
      else if (res.shouldRefreshValid) {
        const ref = await refreshVaultCookieCheckedAtSql(sql, wid, cid);
        if (ref?.cookieCheckedAt && !hasCustomNowFn && nowMs === undefined) {
          state.lastDbCheckedAtMs = Math.max(Number(state.lastDbCheckedAtMs) || 0, toAuthTsMs(ref.cookieCheckedAt));
        }
      }
      if (res.shouldFlushTelemetry) await flushTelemetry();
    },
    async onAuthFailure({ status }) {
      const res = applyCookieFailureTransition(state, { status });
      if (res.shouldPersistExpired) recordCookieExpiryPersisted(state, await persistVaultCookieExpiredSql(sql, wid, cid || effectiveSrc, res.reason));
      return { handledExpiry: res.handledExpiry };
    },
    async onAuthExpired({ reason } = {}) {
      const res = applyCookieExpiredTransition(state, { reason: reason || 'HTTP 401 session expired' });
      if (res.shouldPersistExpired) recordCookieExpiryPersisted(state, await persistVaultCookieExpiredSql(sql, wid, cid || effectiveSrc, res.reason));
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
    if ((errStatus === 429 || errStatus === 403) && !err?._authCooldownRecorded) {
      if (err && typeof err === 'object') err._authCooldownRecorded = true;
      await authHooks.onAuthCooldown({ status: errStatus, retryAfterSec: err?.retryAfterSec, retryAfter: err?.retryAfter, reason: errStatus === 403 ? 'zone_a_burst_403' : 'zone_a_burst_429' });
    }
    throw err;
  } finally {
    await authHooks.flushTelemetry();
  }
}
