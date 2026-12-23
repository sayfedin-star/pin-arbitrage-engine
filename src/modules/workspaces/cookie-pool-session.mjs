/**
 * src/modules/workspaces/cookie-pool-session.mjs
 *
 * Layer-3 Lock-Free `Z1 + Z2` Multi-Cookie Shard Distribution & Anti-Stampede Failover Controller.
 * Extracted from `auth-session-guard.mjs` so both modules stay cleanly `<= 300 NL` with 0 SCCs.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import {
  buildPoolCookieSource,
  toAuthTsMs,
  fetchPoolHealthRowsSql,
  persistVaultCookieExpiredSql,
  persistVaultCookieValidSql,
  flushAuthTelemetryDelta,
  recordCooldownSql
} from './auth-session-sql.mjs';
import {
  DEFAULT_GUARD_TTL_MS,
  initCookieSlotState,
  snapshotCookieSlotState,
  evaluateCookieBeforeRequest,
  applyCookieSuccessTransition,
  applyCookieFailureTransition,
  applyCookieExpiredTransition,
  recordCookieExpiryPersisted,
  applyCookieCooldownTransition,
  reconcileCookieSlotWithDbRow
} from './cookie-state-machine.mjs';
import { orderPoolForShard } from './cookie-pool.mjs';

const DEFAULT_MAX_COOLDOWN_WAIT_MS = 125_000;

function sleepWithSignal(ms, signal = null, sleepImpl = null) {
  const waitMs = Math.max(0, Math.floor(Number(ms) || 0));
  if (waitMs <= 0) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  if (typeof sleepImpl === 'function') {
    return Promise.resolve(sleepImpl(waitMs, signal)).then(() => !signal?.aborted);
  }
  return new Promise((resolve) => {
    let settled = false;
    let onAbort = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(true), waitMs);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) {
      onAbort = () => { clearTimeout(timer); finish(false); };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Lock-free `Z1 + Z2` multi-cookie shard pool controller:
 * - Primary slot `pool[shardIndex % K]` + deterministic hash-sorted backups (`hash(shardIndex, cookie.id)`).
 * - Read-only pool health poll (`SELECT id, cookie_health, auth_cooldown_until, is_enabled FROM workspace_cookie_pool WHERE workspace_id = $wid`) every `guardTtlMs = 15_000 ms`.
 * - Instant in-memory failover on 401 / 3x412 / 429; sleeps until `MIN(auth_cooldown_until)` ONLY when all `K` cookies are cooling.
 * - Splits batched HOT `auth_daily_requests` flushes strictly `WHERE id = $cookieId`.
 */
export function createShardCookiePoolSession({
  sql = null,
  workspaceId = null,
  cookies = [],
  shardIndex = 0,
  guardTtlMs = DEFAULT_GUARD_TTL_MS,
  sleepImpl = null
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const cleanShard = Math.max(0, Math.floor(Number(shardIndex) || 0));
  const safeTtlMs = Math.max(1000, Number(guardTtlMs) || DEFAULT_GUARD_TTL_MS);
  let lastGuardCheckedAt = 0;
  let lastFlushAt = Date.now();

  const ordered = orderPoolForShard(cookies, cleanShard);
  const slots = ordered
    .filter((c) => c && typeof c.rawCookie === 'string' && c.rawCookie.length > 10 && !c.decryptFailed)
    .map((c) => {
      const cid = Number(c.id);
      const health = String(c.cookieHealth || c.cookie_health || 'untested').trim().toLowerCase();
      return initCookieSlotState({
        id: cid,
        label: String(c.label || ''),
        rawCookie: c.rawCookie,
        formattedCookie: c.formattedCookie || c.rawCookie,
        source: buildPoolCookieSource(wid, cid)
      }, {
        cookieId: cid,
        health,
        isEnabled: c.isEnabled !== false && c.is_enabled !== false,
        cooldownUntilMs: c.authCooldownUntilMs ?? c.auth_cooldown_until,
        cookieCheckedAt: c.cookieCheckedAt ?? c.cookie_checked_at
      });
    });
  const slotById = new Map(slots.map((s) => [s.id, s]));
  const hooksById = new Map();

  const flushTelemetry = async () => {
    const byCookieId = new Map();
    for (const s of slots) {
      if (s.pendingRequests > 0) {
        byCookieId.set(s.id, s.pendingRequests);
        s.pendingRequests = 0;
      }
    }
    lastFlushAt = Date.now();
    if (!wid || typeof sql !== 'function' || byCookieId.size === 0) return 0;
    return flushAuthTelemetryDelta(sql, wid, { byCookieId });
  };

  const refreshPoolHealth = async ({ force = false, nowMs = Date.now() } = {}) => {
    if (!wid || typeof sql !== 'function' || slots.length === 0) return;
    if (!force && lastGuardCheckedAt > 0 && (nowMs - lastGuardCheckedAt) < safeTtlMs) return;
    lastGuardCheckedAt = nowMs;
    let rows = null;
    try {
      rows = await fetchPoolHealthRowsSql(sql, wid);
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      return;
    }
    const dbById = new Map((rows || []).map((r) => [Number(r.id), r]));
    for (const s of slots) {
      reconcileCookieSlotWithDbRow(s, dbById.get(s.id) || null, { nowMs, missingRowDisables: true });
    }
  };

  const getHooksForSlot = (slot) => {
    if (hooksById.has(slot.id)) return hooksById.get(slot.id);
    const hooks = {
      getState: () => snapshotCookieSlotState(slot),
      async beforeAuthRequest({ nowMs = Date.now() } = {}) {
        await refreshPoolHealth({ nowMs });
        return evaluateCookieBeforeRequest(slot, { nowMs });
      },
      async onAuthSuccess() {
        const res = applyCookieSuccessTransition(slot, { lastFlushAt, canPersistValid: true, trackTelemetry: true });
        if (res.shouldPersistValid) await persistVaultCookieValidSql(sql, wid, slot.id);
        if (res.shouldFlushTelemetry) await flushTelemetry();
      },
      async onAuthFailure({ status }) {
        const res = applyCookieFailureTransition(slot, { status });
        if (res.shouldPersistExpired) recordCookieExpiryPersisted(slot, await persistVaultCookieExpiredSql(sql, wid, slot.id, res.reason));
        return { handledExpiry: res.handledExpiry };
      },
      async onAuthExpired({ reason } = {}) {
        const res = applyCookieExpiredTransition(slot, { reason: reason || 'HTTP 401 session expired' });
        if (res.shouldPersistExpired) recordCookieExpiryPersisted(slot, await persistVaultCookieExpiredSql(sql, wid, slot.id, res.reason));
      },
      async onAuthCooldown({ status = 429, retryAfterSec, retryAfter, url = '', reason = 'auth_rate_limit' } = {}) {
        const res = applyCookieCooldownTransition(slot, { status, retryAfterSec, retryAfter, url });
        if (!res.triggered) {
          return { persisted: false, triggered: false, retryAfterSec: res.retryAfterSec, cookieId: slot.id };
        }
        const out = await recordCooldownSql(sql, wid, { cookieId: slot.id, status: res.status, retryAfterSec: res.retryAfterSec, reason });
        if (out?.cooldownUntil) slot.cooldownUntilMs = Math.max(slot.cooldownUntilMs, toAuthTsMs(out.cooldownUntil));
        return { persisted: Boolean(out?.ok), triggered: true, retryAfterSec: res.retryAfterSec, cooldownUntil: out?.cooldownUntil || null, cookieId: slot.id };
      },
      flushTelemetry
    };
    hooksById.set(slot.id, hooks);
    return hooks;
  };

  const selectActiveCookie = async ({
    nowMs = undefined,
    allowSleepWhenAllCooling = false,
    maxCooldownWaitMs = DEFAULT_MAX_COOLDOWN_WAIT_MS,
    excludeIds = null,
    signal = null
  } = {}) => {
    const hasExplicitNow = nowMs !== undefined && nowMs !== null;
    const startNow = hasExplicitNow ? Number(nowMs) : Date.now();
    await refreshPoolHealth({ nowMs: startNow });
    const now = hasExplicitNow ? startNow : Date.now();
    for (const s of slots) {
      if (!s.isEnabled || s.expired) continue;
      if (excludeIds && excludeIds.has(s.id)) continue;
      if (s.cooldownUntilMs <= now) {
        return { ok: true, cookieId: s.id, cookie: s.rawCookie, formattedCookie: s.formattedCookie, cookieSource: s.source, authHooks: getHooksForSlot(s), slot: s };
      }
    }
    const eligible = slots.filter((s) => s.isEnabled && !s.expired);
    if (eligible.length === 0) {
      return { ok: false, degradedToGuest: true, allCooling: false, reason: 'cookie_unhealthy', status: 412, minCooldownUntilMs: 0 };
    }
    const cooling = eligible.filter((s) => s.cooldownUntilMs > now);
    if (cooling.length === 0) {
      return { ok: false, degradedToGuest: false, allCooling: false, reason: 'exhausted_attempt_round', status: 429, minCooldownUntilMs: 0 };
    }
    let soonest = cooling[0];
    for (const c of cooling) { if (c.cooldownUntilMs < soonest.cooldownUntilMs) soonest = c; }
    const minCooldownUntilMs = soonest.cooldownUntilMs;
    const waitMs = Math.max(0, minCooldownUntilMs - Date.now());
    if (allowSleepWhenAllCooling && waitMs > 0 && waitMs <= maxCooldownWaitMs) {
      const okSleep = await sleepWithSignal(waitMs, signal, sleepImpl);
      if (!okSleep) return { ok: false, degradedToGuest: false, allCooling: true, aborted: true, reason: 'aborted', status: 499, minCooldownUntilMs };
      if (soonest.cooldownUntilMs <= minCooldownUntilMs) soonest.cooldownUntilMs = 0;
      return { ok: true, waitedMs: waitMs, cookieId: soonest.id, cookie: soonest.rawCookie, formattedCookie: soonest.formattedCookie, cookieSource: soonest.source, authHooks: getHooksForSlot(soonest), slot: soonest };
    }
    return {
      ok: false, degradedToGuest: false, allCooling: true, reason: 'cooldown_active', status: 429,
      minCooldownUntilMs, cooldownUntil: new Date(minCooldownUntilMs).toISOString(), waitMs
    };
  };

  const runWithCookieFailover = async (fn, {
    allowSleepWhenAllCooling = true,
    maxCooldownWaitMs = DEFAULT_MAX_COOLDOWN_WAIT_MS,
    signal = null
  } = {}) => {
    const excludeIds = new Set();
    let sleptForCooldown = false;
    let lastResult = null;
    const maxRounds = Math.max(1, slots.length + 1);
    for (let round = 0; round < maxRounds; round++) {
      let sel = await selectActiveCookie({ allowSleepWhenAllCooling: false, excludeIds, signal });
      if (!sel.ok && sel.allCooling && allowSleepWhenAllCooling && !sleptForCooldown) {
        sleptForCooldown = true;
        excludeIds.clear();
        sel = await selectActiveCookie({ allowSleepWhenAllCooling: true, maxCooldownWaitMs, signal });
      }
      if (!sel.ok) {
        return {
          ok: false, degradedToGuest: Boolean(sel.degradedToGuest), allCooling: Boolean(sel.allCooling),
          reason: sel.reason, status: sel.status, attempts: round, lastResult
        };
      }
      const out = await fn(sel);
      lastResult = out;
      if (!out || out.failover !== true) {
        return { ok: true, cookieId: sel.cookieId, cookieSource: sel.cookieSource, result: out, attempts: round + 1 };
      }
      excludeIds.add(sel.cookieId);
    }
    const nowEnd = Date.now();
    const eligibleEnd = slots.filter((s) => s.isEnabled && !s.expired);
    if (eligibleEnd.length === 0) {
      return { ok: false, degradedToGuest: true, allCooling: false, reason: 'cookie_unhealthy', status: 412, attempts: maxRounds, lastResult };
    }
    if (eligibleEnd.every((s) => s.cooldownUntilMs > nowEnd)) {
      return { ok: false, degradedToGuest: false, allCooling: true, reason: 'cooldown_active', status: 429, attempts: maxRounds, lastResult };
    }
    return { ok: false, degradedToGuest: false, allCooling: false, reason: 'pool_failover_exhausted', status: lastResult?.res?.status || lastResult?.status || 429, attempts: maxRounds, lastResult };
  };

  return {
    workspaceId: wid,
    shardIndex: cleanShard,
    get size() { return slots.length; },
    hasEligibleSlot: () => slots.some((s) => s.isEnabled && !s.expired),
    getSlotById: (id) => slotById.get(Number(id)) || null,
    getPrimaryAuthHooks: () => (slots[0] ? getHooksForSlot(slots[0]) : null),
    refreshPoolHealth,
    selectActiveCookie,
    runWithCookieFailover,
    flushTelemetry
  };
}
