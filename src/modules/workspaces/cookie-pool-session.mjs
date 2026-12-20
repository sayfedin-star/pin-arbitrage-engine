/**
 * src/modules/workspaces/cookie-pool-session.mjs
 *
 * Layer-3 Lock-Free `Z1 + Z2` Multi-Cookie Shard Distribution & Anti-Stampede Failover Controller.
 * Extracted from `auth-session-guard.mjs` so both modules stay cleanly `<= 300 NL` with 0 SCCs.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import {
  UNHEALTHY_COOKIE_STATES,
  buildPoolCookieSource,
  clampCooldownSec,
  toAuthTsMs,
  fetchPoolHealthRowsSql,
  persistVaultCookieExpiredSql,
  persistVaultCookieValidSql,
  flushAuthTelemetryDelta,
  recordCooldownSql
} from './auth-session-sql.mjs';
import { orderPoolForShard } from './cookie-pool.mjs';

const TELEMETRY_FLUSH_EVERY_REQUESTS = 20;
const TELEMETRY_FLUSH_EVERY_MS = 10_000;
const CONSECUTIVE_429_COOLDOWN_THRESHOLD = 2;
const DEFAULT_GUARD_TTL_MS = 15_000;
const DEFAULT_MAX_COOLDOWN_WAIT_MS = 125_000;

const hasExplicitRetryAfter = (raw) => raw !== undefined && raw !== null && String(raw).trim() !== '';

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
      return {
        id: cid,
        label: String(c.label || ''),
        rawCookie: c.rawCookie,
        formattedCookie: c.formattedCookie || c.rawCookie,
        source: buildPoolCookieSource(wid, cid),
        isEnabled: c.isEnabled !== false && c.is_enabled !== false,
        expired: UNHEALTHY_COOKIE_STATES.has(health),
        expiredReason: health === 'expired' ? 'VAULT_EXPIRED' : null,
        expiredPersisted: health === 'expired',
        validatedPersisted: health === 'valid',
        consecutive412Count: 0,
        consecutive429Count: 0,
        cooldownUntilMs: toAuthTsMs(c.authCooldownUntilMs ?? c.auth_cooldown_until),
        pendingRequests: 0
      };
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
      const r = dbById.get(s.id);
      if (!r || r.is_enabled === false) { s.isEnabled = false; continue; }
      s.isEnabled = true;
      const health = String(r.cookie_health || '').trim().toLowerCase();
      if (UNHEALTHY_COOKIE_STATES.has(health)) {
        s.expired = true;
        s.expiredReason = 'VAULT_EXPIRED';
        s.expiredPersisted = true;
      } else if (health === 'valid') {
        s.validatedPersisted = true;
      }
      const dbCdMs = toAuthTsMs(r.auth_cooldown_until);
      if (dbCdMs > s.cooldownUntilMs) s.cooldownUntilMs = dbCdMs;
    }
  };

  const getHooksForSlot = (slot) => {
    if (hooksById.has(slot.id)) return hooksById.get(slot.id);
    const markSlotExpired = async (reason) => {
      slot.expired = true;
      slot.expiredReason = reason || 'HTTP_401';
      if (slot.expiredPersisted) return;
      slot.expiredPersisted = true;
      await persistVaultCookieExpiredSql(sql, wid, slot.id, reason || 'Session cookie expired');
    };
    const hooks = {
      getState: () => ({
        cookieId: slot.id,
        degraded: !slot.isEnabled || slot.expired,
        degradedReason: slot.expiredReason,
        consecutive412Count: slot.consecutive412Count,
        consecutive429Count: slot.consecutive429Count,
        expiredPersisted: slot.expiredPersisted,
        validatedPersisted: slot.validatedPersisted,
        cooldownUntilMs: slot.cooldownUntilMs,
        pendingRequests: slot.pendingRequests
      }),
      async beforeAuthRequest() {
        await refreshPoolHealth();
        if (!slot.isEnabled || slot.expired) {
          return { blocked: true, status: 412, reason: slot.expiredReason || 'AUTH_SESSION_EXPIRED_412', cookieId: slot.id };
        }
        if (slot.cooldownUntilMs > Date.now()) {
          return { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE', cookieId: slot.id };
        }
        return { blocked: false, cookieId: slot.id };
      },
      async onAuthSuccess() {
        slot.consecutive412Count = 0;
        slot.consecutive429Count = 0;
        if (!slot.validatedPersisted) {
          slot.validatedPersisted = true;
          await persistVaultCookieValidSql(sql, wid, slot.id);
        }
        slot.pendingRequests += 1;
        if (slot.pendingRequests >= TELEMETRY_FLUSH_EVERY_REQUESTS || (Date.now() - lastFlushAt) >= TELEMETRY_FLUSH_EVERY_MS) {
          await flushTelemetry();
        }
      },
      async onAuthFailure({ status }) {
        if (Number(status) !== 412) return { handledExpiry: false };
        slot.consecutive412Count += 1;
        if (slot.consecutive412Count >= 3) {
          await markSlotExpired('HTTP 412 login required (3 consecutive)');
          return { handledExpiry: true };
        }
        return { handledExpiry: false };
      },
      async onAuthExpired({ reason } = {}) {
        await markSlotExpired(reason || 'HTTP 401 session expired');
      },
      async onAuthCooldown({ status = 429, retryAfterSec, retryAfter, reason = 'auth_rate_limit' } = {}) {
        const code = Number(status) || 429;
        const explicit = hasExplicitRetryAfter(retryAfter);
        if (code === 429) slot.consecutive429Count += 1;
        const safeSec = clampCooldownSec(retryAfterSec);
        if (!explicit && slot.consecutive429Count < CONSECUTIVE_429_COOLDOWN_THRESHOLD) {
          return { persisted: false, triggered: false, retryAfterSec: safeSec, cookieId: slot.id };
        }
        slot.cooldownUntilMs = Math.max(slot.cooldownUntilMs, Date.now() + safeSec * 1000);
        const out = await recordCooldownSql(sql, wid, { cookieId: slot.id, status: code, retryAfterSec: safeSec, reason });
        return { persisted: Boolean(out?.ok), triggered: true, retryAfterSec: safeSec, cooldownUntil: out?.cooldownUntil || null, cookieId: slot.id };
      },
      flushTelemetry
    };
    hooksById.set(slot.id, hooks);
    return hooks;
  };

  const selectActiveCookie = async ({
    nowMs = Date.now(),
    allowSleepWhenAllCooling = false,
    maxCooldownWaitMs = DEFAULT_MAX_COOLDOWN_WAIT_MS,
    excludeIds = null,
    signal = null
  } = {}) => {
    await refreshPoolHealth({ nowMs });
    const now = Date.now();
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
      if (soonest.cooldownUntilMs <= Date.now()) soonest.cooldownUntilMs = 0;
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
    return { ok: false, degradedToGuest: true, allCooling: false, reason: 'pool_failover_exhausted', status: 412, attempts: maxRounds, lastResult };
  };

  return {
    workspaceId: wid,
    shardIndex: cleanShard,
    get size() { return slots.length; },
    getSlotById: (id) => slotById.get(Number(id)) || null,
    getPrimaryAuthHooks: () => (slots[0] ? getHooksForSlot(slots[0]) : null),
    refreshPoolHealth,
    selectActiveCookie,
    runWithCookieFailover,
    flushTelemetry
  };
}
