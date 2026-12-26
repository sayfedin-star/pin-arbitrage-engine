/**
 * src/modules/workspaces/cookie-pool-session.mjs
 *
 * Layer-3 Lock-Free `Z1 + Z2` Multi-Cookie Shard Distribution, Fleet Pacer & Anti-Stampede Failover Controller.
 * Extracted from `auth-session-guard.mjs` so both modules stay cleanly `<= 418 NL` with 0 SCCs.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import {
  AuthCookieUnavailableError,
  createPinterestAuthCircuitBreaker,
  globalPinterestAuthCircuitBreaker
} from '../../core/pinterest/circuit-breaker-hosts.mjs';
import {
  buildPoolCookieSource, toAuthTsMs, fetchPoolHealthRowsSql, persistVaultCookieExpiredSql,
  persistVaultCookieValidSql, refreshVaultCookieCheckedAtSql, flushAuthTelemetryDelta, recordCooldownSql
} from './auth-session-sql.mjs';
import {
  DEFAULT_GUARD_TTL_MS, DEFAULT_VALID_REFRESH_INTERVAL_MS, initCookieSlotState, snapshotCookieSlotState, evaluateCookieBeforeRequest,
  applyCookieRequestSentTransition, applyCookieSuccessTransition, recordCookieValidRefreshResult, applyCookieFailureTransition,
  applyCookieExpiredTransition, recordCookieExpiryPersisted, applyCookieCooldownTransition,
  reconcileCookieSlotWithDbRow
} from './cookie-state-machine.mjs';
import {
  DEFAULT_MAX_CUMULATIVE_COOLDOWN_WAIT_MS, EXTENDED_COOLDOWN_MAX_SEC,
  createCookieFleetPacer, createCooldownWaitCoordinator
} from './cookie-fleet-pacer.mjs';
import { orderPoolForShard } from './cookie-pool.mjs';

const DEFAULT_MAX_COOLDOWN_WAIT_MS = 125_000;

/**
 * Lock-free `Z1 + Z2` multi-cookie shard pool controller:
 * - Primary slot `pool[shardIndex % K]` + deterministic hash-sorted backups (`hash(shardIndex, cookie.id)`).
 * - Read-only pool health poll (`SELECT id, cookie_health, auth_cooldown_until, is_enabled FROM workspace_cookie_pool WHERE workspace_id = $wid`) every `guardTtlMs = 15_000 ms`.
 * - Instant 0ms failover on confirmed expired/401/3x412/429/soft-block; sleeps until `MIN(auth_cooldown_until)` ONLY when all `K` eligible cookies are cooling (cumulative shard cap `<= 600_000ms`).
 * - Dynamic `K_effective` fleet pacing, Guest-Oracle 3-strike soft-block escalation, sibling circuit-breaker isolation, and HOT per-cookie telemetry flushes.
 */
export function createShardCookiePoolSession({
  sql = null, workspaceId = null, cookies = [], shardIndex = 0,
  guardTtlMs = DEFAULT_GUARD_TTL_MS, validRefreshIntervalMs = DEFAULT_VALID_REFRESH_INTERVAL_MS,
  sleepImpl = null, fleetPacing = null,
  nowFn = null, randomFn = null, authCircuitBreaker = globalPinterestAuthCircuitBreaker
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const cleanShard = Math.max(0, Math.floor(Number(shardIndex) || 0));
  const safeTtlMs = Math.max(1000, Number(guardTtlMs) || DEFAULT_GUARD_TTL_MS);
  const safeValidRefreshMs = Number.isFinite(Number(validRefreshIntervalMs)) && Number(validRefreshIntervalMs) > 0
    ? Number(validRefreshIntervalMs)
    : DEFAULT_VALID_REFRESH_INTERVAL_MS;
  const effectiveNowFn = typeof nowFn === 'function' ? nowFn : Date.now;
  const hasCustomNowFn = typeof nowFn === 'function';
  const effectiveRandomFn = typeof randomFn === 'function' ? randomFn : Math.random;
  const resolveNow = (rawNow) => (
    rawNow !== undefined && rawNow !== null && Number.isFinite(Number(rawNow)) ? Number(rawNow) : Number(effectiveNowFn())
  );

  let lastGuardCheckedAt = 0;
  let lastFlushAt = resolveNow();
  let lastActiveCookieId = null;

  const initNow = resolveNow();
  const slots = orderPoolForShard(cookies, cleanShard)
    .filter((c) => c && typeof c.rawCookie === 'string' && c.rawCookie.length > 10 && !c.decryptFailed)
    .map((c) => {
      const cid = Number(c.id);
      const health = String(c.cookieHealth || c.cookie_health || 'untested').trim().toLowerCase();
      return initCookieSlotState({
        id: cid, label: String(c.label || ''), rawCookie: c.rawCookie,
        formattedCookie: c.formattedCookie || c.rawCookie, source: buildPoolCookieSource(wid, cid),
        circuitBreaker: createPinterestAuthCircuitBreaker({
          name: `pinterest-www-auth:cookie:${cid}`, host: 'www_auth',
          nowFn: effectiveNowFn, randomFn: effectiveRandomFn, jitterRatio: 0
        })
      }, {
        cookieId: cid, health, isEnabled: c.isEnabled !== false && c.is_enabled !== false,
        cooldownUntilMs: c.authCooldownUntilMs ?? c.auth_cooldown_until,
        cookieCheckedAt: c.cookieCheckedAt ?? c.cookie_checked_at, nowMs: initNow
      });
    });
  const slotById = new Map(slots.map((s) => [s.id, s]));
  const hooksById = new Map();
  const trippedExternalBreakerUntil = new Map();
  const pacer = createCookieFleetPacer({ slots, shardIndex: cleanShard, fleetPacing, nowFn: effectiveNowFn, randomFn: effectiveRandomFn });
  const maxCumulativeWaitMs = Math.min(DEFAULT_MAX_CUMULATIVE_COOLDOWN_WAIT_MS, pacer.maxCumulativeCooldownWaitMs);
  const cooldownCoordinator = createCooldownWaitCoordinator({ maxCumulativeWaitMs, nowFn: effectiveNowFn, sleepImpl });

  const isExternalBreakerOpen = (now) => Boolean(authCircuitBreaker && (authCircuitBreaker.isOpen?.(now) || authCircuitBreaker.isOpen?.()));
  const recordExternalBreakerTrip = (cookieId, now) => {
    const cid = Number(cookieId);
    if (!Number.isInteger(cid) || cid <= 0 || !authCircuitBreaker) return;
    const remMs = Math.max(Number(authCircuitBreaker.getRemainingCooldownMs?.(now) || 0), Number(authCircuitBreaker.getRemainingCooldownMs?.() || 0));
    const untilMs = remMs > 0 ? (now + remMs) : (now + 30_000);
    trippedExternalBreakerUntil.set(cid, Math.max(trippedExternalBreakerUntil.get(cid) || 0, untilMs));
  };
  const isSlotBreakerBlocked = (slot, now) => Boolean(
    slot.circuitBreaker?.isOpen?.(now)
    || (isExternalBreakerOpen(now) && (trippedExternalBreakerUntil.get(slot.id) || 0) > now)
  );

  const flushTelemetry = async () => {
    const byCookieId = new Map();
    for (const s of slots) {
      if (s.pendingRequests > 0) {
        byCookieId.set(s.id, s.pendingRequests);
        s.pendingRequests = 0;
      }
    }
    lastFlushAt = resolveNow();
    if (!wid || typeof sql !== 'function' || byCookieId.size === 0) return 0;
    return flushAuthTelemetryDelta(sql, wid, { byCookieId });
  };

  const refreshPoolHealth = async ({ force = false, nowMs = undefined } = {}) => {
    const now = resolveNow(nowMs);
    if (!wid || typeof sql !== 'function' || slots.length === 0) {
      pacer.syncCoolingStates(now);
      return;
    }
    if (!force && lastGuardCheckedAt > 0 && (now - lastGuardCheckedAt) < safeTtlMs) {
      pacer.syncCoolingStates(now);
      return;
    }
    lastGuardCheckedAt = now;
    let rows = null;
    try {
      rows = await fetchPoolHealthRowsSql(sql, wid);
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      pacer.syncCoolingStates(now);
      return;
    }
    const dbById = new Map((rows || []).map((r) => [Number(r.id), r]));
    for (const s of slots) {
      reconcileCookieSlotWithDbRow(s, dbById.get(s.id) || null, { nowMs: now, missingRowDisables: true });
    }
    pacer.syncCoolingStates(now);
  };

  const notifyCookieSwitch = (nextCookieId, { nowMs = undefined } = {}) => {
    const cid = Number(nextCookieId);
    const slot = slotById.get(cid);
    const now = resolveNow(nowMs);
    if (
      !slot || slots.length <= 1
      || (lastActiveCookieId !== null && slot.id === lastActiveCookieId)
      || slot.isEnabled === false || slot.expired || slot.degraded
      || Number(slot.cooldownUntilMs || 0) > now
      || isSlotBreakerBlocked(slot, now)
    ) {
      return { switched: false, resetBreaker: false, cookieId: Number.isInteger(cid) ? cid : null };
    }
    const breaker = authCircuitBreaker;
    const wasOpen = Boolean(isExternalBreakerOpen(now) || breaker?.state === 'OPEN' || breaker?.state === 'HALF_OPEN');
    if (wasOpen && lastActiveCookieId !== null) recordExternalBreakerTrip(lastActiveCookieId, now);
    if ((trippedExternalBreakerUntil.get(slot.id) || 0) > now) {
      return { switched: false, resetBreaker: false, cookieId: slot.id };
    }
    if (wasOpen || Number(breaker?.consecutiveFailures || 0) > 0) breaker?.reset?.();
    lastActiveCookieId = slot.id;
    return { switched: true, resetBreaker: wasOpen, cookieId: slot.id };
  };

  const recordSerpGuestOracleOutcome = async ({ cookieId = null, authOrganic = 0, guestOrganic = 0, nowMs = undefined } = {}) => {
    const hasExplicitNow = nowMs !== undefined && nowMs !== null;
    const now = resolveNow(nowMs);
    const slot = slotById.get(Number(cookieId));
    if (!slot) return { triggered: false, failover: false, strikes: 0, escalations: 0, safeRps: pacer.baseSafeRps, ignored: true };
    const evalOut = pacer.evaluateGuestOracleOutcome(slot, { authOrganic, guestOrganic, nowMs: now });
    if (!evalOut.triggered) return evalOut;

    const tr = applyCookieCooldownTransition(slot, {
      status: 429, retryAfterSec: evalOut.cooldownSec, retryAfter: String(evalOut.cooldownSec),
      maxCooldownSec: EXTENDED_COOLDOWN_MAX_SEC, nowMs: now
    });
    let persisted = false;
    if (wid && typeof sql === 'function') {
      const dbOut = await recordCooldownSql(sql, wid, {
        cookieId: slot.id, status: 429, retryAfterSec: evalOut.cooldownSec,
        maxCooldownSec: EXTENDED_COOLDOWN_MAX_SEC, reason: 'serp_soft_block_guest_oracle'
      });
      persisted = Boolean(dbOut?.ok);
      if (dbOut?.cooldownUntil && !hasExplicitNow && !hasCustomNowFn) {
        slot.cooldownUntilMs = Math.max(slot.cooldownUntilMs, toAuthTsMs(dbOut.cooldownUntil));
      }
    }
    pacer.syncCoolingStates(now);
    return {
      triggered: true, failover: true, strikes: 0, escalations: evalOut.escalations,
      cooldownSec: evalOut.cooldownSec, cooldownUntilMs: Math.max(tr.cooldownUntilMs, Number(slot.cooldownUntilMs || 0)),
      nextSafeRps: evalOut.nextSafeRps, safeRps: evalOut.nextSafeRps, persisted
    };
  };

  const getHooksForSlot = (slot) => {
    if (hooksById.has(slot.id)) return hooksById.get(slot.id);
    const hooks = {
      getState: () => snapshotCookieSlotState(slot),
      getCircuitBreaker: () => slot.circuitBreaker,
      getPacingConfig: ({ nowMs = undefined } = {}) => pacer.getPacingConfig(slot, { nowMs }),
      checkLocalSlotReady: ({ nowMs = undefined } = {}) => {
        const now = resolveNow(nowMs);
        const ev = evaluateCookieBeforeRequest(slot, { nowMs: now });
        if (ev.blocked && ev.status === 429) {
          ev.retryAfterSec = Math.max(1, Math.ceil(Math.max(0, Number(slot.cooldownUntilMs || 0) - now) / 1000));
        }
        return ev;
      },
      async beforeAuthRequest({ nowMs = undefined } = {}) {
        const now = resolveNow(nowMs);
        await refreshPoolHealth({ nowMs: now });
        return evaluateCookieBeforeRequest(slot, { nowMs: now });
      },
      async onAuthRequestSent() {
        const res = applyCookieRequestSentTransition(slot, { nowMs: resolveNow(), lastFlushAt, trackTelemetry: true });
        if (res.shouldFlushTelemetry) await flushTelemetry();
      },
      async onAuthSuccess({ skipTelemetry = false, nowMs = undefined } = {}) {
        const now = resolveNow(nowMs);
        trippedExternalBreakerUntil.delete(slot.id);
        const res = applyCookieSuccessTransition(slot, {
          nowMs: now, lastFlushAt, canPersistValid: true, trackTelemetry: !skipTelemetry,
          validRefreshIntervalMs: safeValidRefreshMs
        });
        if (res.shouldPersistValid) await persistVaultCookieValidSql(sql, wid, slot.id);
        else if (res.shouldRefreshValid) {
          recordCookieValidRefreshResult(slot, res.prevValidRefreshAtMs, await refreshVaultCookieCheckedAtSql(sql, wid, slot.id), { syncDbCheckedAt: !hasCustomNowFn && nowMs === undefined });
        }
        if (res.shouldFlushTelemetry) await flushTelemetry();
      },
      async onAuthFailure({ status }) {
        const res = applyCookieFailureTransition(slot, { status });
        if (res.shouldPersistExpired) recordCookieExpiryPersisted(slot, await persistVaultCookieExpiredSql(sql, wid, slot.id, res.reason));
        return { handledExpiry: res.handledExpiry };
      },
      async onAuthExpired({ reason } = {}) {
        const res = applyCookieExpiredTransition(slot, { reason: reason || 'HTTP 401 session expired', nowMs: resolveNow() });
        if (res.shouldPersistExpired) recordCookieExpiryPersisted(slot, await persistVaultCookieExpiredSql(sql, wid, slot.id, res.reason));
      },
      async onAuthCooldown({ status = 429, retryAfterSec, retryAfter, maxCooldownSec = undefined, url = '', reason = 'auth_rate_limit' } = {}) {
        const now = resolveNow();
        const res = applyCookieCooldownTransition(slot, { status, retryAfterSec, retryAfter, maxCooldownSec, url, nowMs: now });
        if (!res.triggered) {
          return { persisted: false, triggered: false, retryAfterSec: res.retryAfterSec, cookieId: slot.id };
        }
        pacer.markSlotEnteredCooldown(slot.id);
        const out = await recordCooldownSql(sql, wid, { cookieId: slot.id, status: res.status, retryAfterSec: res.retryAfterSec, maxCooldownSec, reason });
        if (out?.cooldownUntil && !hasCustomNowFn) slot.cooldownUntilMs = Math.max(slot.cooldownUntilMs, toAuthTsMs(out.cooldownUntil));
        return { persisted: Boolean(out?.ok), triggered: true, retryAfterSec: res.retryAfterSec, cooldownUntil: out?.cooldownUntil || null, cookieId: slot.id };
      },
      flushTelemetry
    };
    hooksById.set(slot.id, hooks);
    return hooks;
  };

  const buildSelectedSlot = (s, extra = {}) => ({
    ok: true, ...extra, cookieId: s.id, cookie: s.rawCookie,
    formattedCookie: s.formattedCookie, cookieSource: s.source, authHooks: getHooksForSlot(s), slot: s
  });

  const selectActiveCookie = async ({
    nowMs = undefined, allowSleepWhenAllCooling = false, maxCooldownWaitMs = undefined, excludeIds = null, signal = null
  } = {}) => {
    if (signal?.aborted) {
      return { ok: false, degradedToGuest: false, allCooling: false, aborted: true, reason: 'aborted', status: 499, minCooldownUntilMs: 0 };
    }
    const hasExplicitNow = nowMs !== undefined && nowMs !== null;
    const startNow = resolveNow(nowMs);
    await refreshPoolHealth({ nowMs: startNow });
    const now = hasExplicitNow ? startNow : resolveNow();
    const pickReadySlot = (refNow) => {
      for (const s of slots) {
        if (!s.isEnabled || s.expired || s.degraded) continue;
        if (excludeIds && excludeIds.has(s.id)) continue;
        if (s.cooldownUntilMs <= refNow && !isSlotBreakerBlocked(s, refNow)) return s;
      }
      return null;
    };
    const immediateSlot = pickReadySlot(now);
    if (immediateSlot) return buildSelectedSlot(immediateSlot);

    const classifyBlockedPoolState = (refNow) => {
      const eligible = slots.filter((s) => s.isEnabled && !s.expired && !s.degraded);
      if (eligible.length === 0) {
        return { soonest: null, blockedResult: { ok: false, degradedToGuest: true, allCooling: false, reason: 'cookie_unhealthy', status: 412, minCooldownUntilMs: 0 } };
      }
      const cooling = eligible.filter((s) => s.cooldownUntilMs > refNow);
      if (cooling.length === 0) {
        const anyBreakerBlocked = eligible.some((s) => !(excludeIds && excludeIds.has(s.id)) && isSlotBreakerBlocked(s, refNow))
          || eligible.every((s) => isSlotBreakerBlocked(s, refNow));
        if (anyBreakerBlocked) {
          return { soonest: null, blockedResult: { ok: false, degradedToGuest: false, allCooling: false, circuitBreakerOpen: true, reason: 'circuit_breaker_open', status: 503, minCooldownUntilMs: 0 } };
        }
        return { soonest: null, blockedResult: { ok: false, degradedToGuest: false, allCooling: false, reason: 'exhausted_attempt_round', status: 429, minCooldownUntilMs: 0 } };
      }
      let soonest = cooling[0];
      for (const c of cooling) { if (c.cooldownUntilMs < soonest.cooldownUntilMs) soonest = c; }
      const minCooldownUntilMs = soonest.cooldownUntilMs;
      const waitMs = Math.max(0, minCooldownUntilMs - refNow);
      const remainingBudgetMs = Math.max(0, maxCumulativeWaitMs - cooldownCoordinator.cumulativeWaitMs);
      return {
        soonest, minCooldownUntilMs, waitMs,
        blockedResult: {
          ok: false, degradedToGuest: false, allCooling: true, cooldownBudgetExhausted: waitMs > remainingBudgetMs,
          reason: 'cooldown_active', status: 429, minCooldownUntilMs, cooldownUntil: new Date(minCooldownUntilMs).toISOString(), waitMs
        }
      };
    };

    const blocked = classifyBlockedPoolState(hasExplicitNow ? now : resolveNow());
    if (!blocked.soonest) return blocked.blockedResult;
    const { soonest, minCooldownUntilMs, waitMs } = blocked;
    const defaultSingleCap = pacer.enabled ? maxCumulativeWaitMs : DEFAULT_MAX_COOLDOWN_WAIT_MS;
    const requestedCap = maxCooldownWaitMs !== undefined && maxCooldownWaitMs !== null
      ? Math.max(0, Math.floor(Number(maxCooldownWaitMs) || 0))
      : defaultSingleCap;

    const releaseCooledSlot = (wakeNow) => {
      if (soonest.cooldownUntilMs <= minCooldownUntilMs) soonest.cooldownUntilMs = 0;
      if (soonest.cooldownUntilMs <= wakeNow && soonest.circuitBreaker?.isOpen?.(wakeNow) && /429|403/i.test(String(soonest.circuitBreaker.lastTripReason || ''))) {
        soonest.circuitBreaker.reset();
      }
      pacer.syncCoolingStates(wakeNow);
    };

    if (waitMs <= 0) {
      releaseCooledSlot(hasExplicitNow ? now : resolveNow());
      return buildSelectedSlot(soonest, { waitedMs: 0 });
    }
    if (allowSleepWhenAllCooling) {
      const wakeOffsetRaw = pacer.enabled ? pacer.computePhaseStaggerMs({ nowMs: minCooldownUntilMs, cookieId: soonest.id }) : 0;
      const waitRes = await cooldownCoordinator.waitForCooldown({
        waitMs, requestedCapMs: requestedCap, wakeOffsetRaw, targetUntilMs: minCooldownUntilMs, signal,
        onBeforeSleep: () => pacer.markSlotEnteredCooldown(soonest.id),
        onWakeComplete: (actualWaitMs) => releaseCooledSlot(hasExplicitNow ? (now + actualWaitMs) : resolveNow())
      });
      if (waitRes.aborted) return { ok: false, degradedToGuest: false, allCooling: true, aborted: true, reason: 'aborted', status: 499, minCooldownUntilMs };
      if (waitRes.ok) {
        const wakeNow = hasExplicitNow ? (now + waitRes.waitedMs) : resolveNow();
        await refreshPoolHealth({ nowMs: wakeNow });
        const chosen = (soonest.isEnabled && !soonest.expired && !soonest.degraded && !(excludeIds && excludeIds.has(soonest.id)) && soonest.cooldownUntilMs <= wakeNow && !isSlotBreakerBlocked(soonest, wakeNow))
          ? soonest
          : pickReadySlot(wakeNow);
        if (chosen) return buildSelectedSlot(chosen, { waitedMs: waitRes.waitedMs });
        return classifyBlockedPoolState(wakeNow).blockedResult;
      }
      return { ...blocked.blockedResult, cooldownBudgetExhausted: Boolean(waitRes.budgetExhausted) };
    }
    return blocked.blockedResult;
  };

  const runWithCookieFailover = async (fn, { allowSleepWhenAllCooling = true, maxCooldownWaitMs = undefined, signal = null } = {}) => {
    const excludeIds = new Set();
    let sleptForCooldown = false;
    let lastResult = null;
    const maxRounds = Math.max(1, slots.length + 1);
    for (let round = 0; round < maxRounds; round++) {
      if (signal?.aborted) return { ok: false, degradedToGuest: false, allCooling: false, aborted: true, reason: 'aborted', status: 499, attempts: round, lastResult };
      let sel = await selectActiveCookie({ allowSleepWhenAllCooling: false, excludeIds, signal });
      if (!sel.ok && sel.allCooling && !sel.aborted && allowSleepWhenAllCooling && !sleptForCooldown) {
        sleptForCooldown = true;
        const sleepNow = resolveNow();
        for (const id of excludeIds) { if ((slotById.get(id)?.cooldownUntilMs || 0) > sleepNow) excludeIds.delete(id); }
        sel = await selectActiveCookie({ allowSleepWhenAllCooling: true, maxCooldownWaitMs, excludeIds, signal });
      }
      if (!sel.ok) {
        return {
          ok: false, degradedToGuest: Boolean(sel.degradedToGuest), allCooling: Boolean(sel.allCooling),
          ...(sel.aborted ? { aborted: true } : {}), ...(sel.circuitBreakerOpen ? { circuitBreakerOpen: true } : {}),
          ...(sel.cooldownBudgetExhausted ? { cooldownBudgetExhausted: true } : {}),
          reason: sel.reason, status: sel.status, attempts: round, lastResult
        };
      }
      if ((lastActiveCookieId !== null && sel.cookieId !== lastActiveCookieId) || (lastActiveCookieId === null && slots.length > 1 && sel.cookieId !== slots[0].id)) {
        notifyCookieSwitch(sel.cookieId);
      } else { lastActiveCookieId = sel.cookieId; }
      let out;
      try { out = await fn(sel); } catch (err) {
        if (err instanceof AuthCookieUnavailableError || err?.code === 'AUTH_COOKIE_UNAVAILABLE') {
          out = { failover: true, status: err.status || 429, reason: err.reason || 'AUTH_COOKIE_UNAVAILABLE', localAuthBlocked: true };
        } else { throw err; }
      }
      lastResult = out;
      const postNow = resolveNow();
      if (out?.circuitBreakerOpen || isExternalBreakerOpen(postNow)) recordExternalBreakerTrip(sel.cookieId, postNow);
      if (!out || out.failover !== true) return { ok: true, cookieId: sel.cookieId, cookieSource: sel.cookieSource, result: out, attempts: round + 1 };
      excludeIds.add(sel.cookieId);
    }
    const nowEnd = resolveNow();
    const eligibleEnd = slots.filter((s) => s.isEnabled && !s.expired && !s.degraded);
    if (eligibleEnd.length === 0) return { ok: false, degradedToGuest: true, allCooling: false, reason: 'cookie_unhealthy', status: 412, attempts: maxRounds, lastResult };
    if (eligibleEnd.every((s) => s.cooldownUntilMs > nowEnd)) return { ok: false, degradedToGuest: false, allCooling: true, reason: 'cooldown_active', status: 429, attempts: maxRounds, lastResult };
    if (eligibleEnd.every((s) => isSlotBreakerBlocked(s, nowEnd))) return { ok: false, degradedToGuest: false, allCooling: false, circuitBreakerOpen: true, reason: 'circuit_breaker_open', status: 503, attempts: maxRounds, lastResult };
    return { ok: false, degradedToGuest: false, allCooling: false, reason: 'pool_failover_exhausted', status: lastResult?.res?.status || lastResult?.status || 429, attempts: maxRounds, lastResult };
  };

  return {
    workspaceId: wid,
    shardIndex: cleanShard,
    get size() { return slots.length; },
    get cumulativeCooldownWaitMs() { return cooldownCoordinator.cumulativeWaitMs; },
    hasEligibleSlot: () => slots.some((s) => s.isEnabled && !s.expired && !s.degraded),
    getSlotById: (id) => slotById.get(Number(id)) || null,
    getPrimaryAuthHooks: () => (slots[0] ? getHooksForSlot(slots[0]) : null),
    computePhaseStaggerMs: (opts = {}) => pacer.computePhaseStaggerMs(opts),
    recordSerpGuestOracleOutcome,
    notifyCookieSwitch,
    refreshPoolHealth,
    selectActiveCookie,
    runWithCookieFailover,
    flushTelemetry
  };
}
