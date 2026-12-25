/**
 * src/modules/workspaces/cookie-fleet-pacer.mjs
 *
 * Layer-3 Pure Cookie Fleet Pacer, Dynamic `K_effective` Interval Planner,
 * Cookie-Aware Phase Stagger, and Guest-Oracle Soft-Block Escalation SSOT (`< 220` NL, 0 SQL, 0 SCCs).
 */

export const DEFAULT_MAX_CUMULATIVE_COOLDOWN_WAIT_MS = 600_000;
export const EXTENDED_COOLDOWN_MAX_SEC = 600;

const DEFAULT_SAFE_RPS_PER_COOKIE = 2.0;
const MIN_SAFE_RPS_PER_COOKIE = 0.5;
const MAX_SAFE_RPS_PER_COOKIE = 10.0;
const JITTER_RATIO = 0.1;
const GUEST_ORACLE_MIN_ORGANIC = 10;
const SOFT_BLOCK_STRIKE_THRESHOLD = 3;
const SOFT_BLOCK_COOLDOWN_LADDER_SEC = Object.freeze([180, 360, 600]);

function clampPositiveNumber(raw, fallback, min, max) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function clampRandom(randomFn) {
  const r = Number(randomFn());
  return Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0;
}

function isSlotEffective(slot, nowMs) {
  return Boolean(slot && slot.isEnabled !== false && !slot.expired && !slot.degraded && Number(slot.cooldownUntilMs || 0) <= nowMs);
}

function sleepWithSignal(ms, signal = null, sleepImpl = null) {
  const waitMs = Math.max(0, Math.floor(Number(ms) || 0));
  if (waitMs <= 0) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  if (typeof sleepImpl === 'function') {
    return new Promise((resolve) => {
      let settled = false;
      let onAbort = null;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        resolve(ok);
      };
      if (signal) {
        onAbort = () => finish(false);
        signal.addEventListener('abort', onAbort, { once: true });
      }
      Promise.resolve(sleepImpl(waitMs, signal)).then(() => finish(!signal?.aborted), () => finish(false));
    });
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
 * Single-flight all-cooling sleep coalescer & cumulative wall-clock budget SSOT (`<= 600_000ms`).
 * Concurrent callers share one sleep window (charging budget strictly once) while preserving
 * independent per-caller `< 50ms` `AbortSignal` cancellation without cancelling active siblings.
 */
export function createCooldownWaitCoordinator({
  maxCumulativeWaitMs = DEFAULT_MAX_CUMULATIVE_COOLDOWN_WAIT_MS,
  nowFn = Date.now,
  sleepImpl = null
} = {}) {
  const budgetCapMs = Math.max(0, Math.floor(Number(maxCumulativeWaitMs) || 0));
  const effectiveNowFn = typeof nowFn === 'function' ? nowFn : Date.now;
  let cumulativeWaitMs = 0;
  let activeWait = null;

  const awaitWaitForCaller = (wait, signal) => {
    if (signal?.aborted) return Promise.resolve({ completed: false, aborted: true, waitedMs: 0 });
    wait.waiters += 1;
    return new Promise((resolve) => {
      let settled = false;
      let onAbort = null;
      const finish = (completed, aborted) => {
        if (settled) return;
        settled = true;
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        wait.waiters = Math.max(0, wait.waiters - 1);
        if (wait.waiters === 0 && !wait.done) wait.sleepController.abort();
        resolve({ completed, aborted, waitedMs: completed ? wait.totalWaitMs : 0 });
      };
      if (signal) {
        onAbort = () => finish(false, true);
        signal.addEventListener('abort', onAbort, { once: true });
      }
      wait.promise.then((ok) => finish(Boolean(ok && !signal?.aborted), Boolean(signal?.aborted)));
    });
  };

  return {
    get cumulativeWaitMs() { return cumulativeWaitMs; },
    async waitForCooldown({
      waitMs, requestedCapMs, wakeOffsetRaw = 0, targetUntilMs = 0, signal = null,
      onBeforeSleep = null, onWakeComplete = null
    } = {}) {
      if (signal?.aborted) return { ok: false, aborted: true, budgetExhausted: false, waitedMs: 0 };
      const cleanWaitMs = Math.max(0, Math.floor(Number(waitMs) || 0));
      const cleanReqCap = Math.max(0, Math.floor(Number(requestedCapMs) || 0));
      if (activeWait && !activeWait.done && activeWait.targetUntilMs <= targetUntilMs) {
        const estRemaining = Math.max(0, activeWait.startedAtMs + activeWait.totalWaitMs - Number(effectiveNowFn()));
        if (estRemaining <= cleanReqCap) {
          const res = await awaitWaitForCaller(activeWait, signal);
          return res.aborted
            ? { ok: false, aborted: true, budgetExhausted: false, waitedMs: 0 }
            : { ok: res.completed, aborted: false, budgetExhausted: false, waitedMs: res.waitedMs, coalesced: true };
        }
        return { ok: false, aborted: false, budgetExhausted: false, waitedMs: 0 };
      }
      const reserved = activeWait && !activeWait.charged ? activeWait.totalWaitMs : 0;
      const remainingBudgetMs = Math.max(0, budgetCapMs - cumulativeWaitMs - reserved);
      const effectiveMaxWaitMs = Math.min(cleanReqCap, remainingBudgetMs);
      if (cleanWaitMs > effectiveMaxWaitMs) {
        return { ok: false, aborted: false, budgetExhausted: cleanWaitMs > remainingBudgetMs, waitedMs: 0 };
      }
      const totalWaitMs = cleanWaitMs + Math.min(Math.max(0, Math.floor(Number(wakeOffsetRaw) || 0)), Math.max(0, effectiveMaxWaitMs - cleanWaitMs));
      if (typeof onBeforeSleep === 'function') onBeforeSleep(totalWaitMs);
      const sleepController = new AbortController();
      const wait = {
        targetUntilMs, totalWaitMs, startedAtMs: Number(effectiveNowFn()),
        sleepController, waiters: 0, done: false, charged: false, promise: null
      };
      wait.promise = sleepWithSignal(totalWaitMs, sleepController.signal, sleepImpl).then((ok) => {
        wait.done = true;
        if (ok && !wait.charged) {
          wait.charged = true;
          cumulativeWaitMs = Math.min(budgetCapMs, cumulativeWaitMs + totalWaitMs);
          if (typeof onWakeComplete === 'function') onWakeComplete(totalWaitMs);
        }
        if (activeWait === wait) activeWait = null;
        return ok;
      });
      activeWait = wait;
      const res = await awaitWaitForCaller(wait, signal);
      return res.aborted
        ? { ok: false, aborted: true, budgetExhausted: false, waitedMs: 0 }
        : { ok: res.completed, aborted: false, budgetExhausted: false, waitedMs: res.waitedMs, coalesced: false };
    }
  };
}

/**
 * Pure per-shard cookie fleet pacer managing dynamic `K_effective`, per-cookie `safeRps`,
 * Guest-Oracle 3-strike soft-block escalations, and startup/post-cooldown phase stagger.
 */
export function createCookieFleetPacer({
  slots = [], shardIndex = 0, fleetPacing = null, nowFn = Date.now, randomFn = Math.random
} = {}) {
  const cfg = fleetPacing && typeof fleetPacing === 'object' ? fleetPacing : null;
  const enabled = Boolean(cfg?.enabled === true);
  const cleanShard = Math.max(0, Math.floor(Number(shardIndex) || 0));
  const activeShards = Math.max(1, Math.floor(clampPositiveNumber(cfg?.activeShards, 1, 1, 1000)));
  const baseSafeRps = clampPositiveNumber(cfg?.safeRpsPerCookie, DEFAULT_SAFE_RPS_PER_COOKIE, MIN_SAFE_RPS_PER_COOKIE, MAX_SAFE_RPS_PER_COOKIE);
  const maxCumulativeCooldownWaitMs = Math.floor(
    clampPositiveNumber(cfg?.maxCumulativeCooldownWaitMs, DEFAULT_MAX_CUMULATIVE_COOLDOWN_WAIT_MS, 0, DEFAULT_MAX_CUMULATIVE_COOLDOWN_WAIT_MS)
  );
  const effectiveNowFn = typeof nowFn === 'function' ? nowFn : Date.now;
  const effectiveRandomFn = typeof randomFn === 'function' ? randomFn : Math.random;

  const slotList = Array.isArray(slots) ? slots : [];
  const stateById = new Map();
  const initNow = Number(effectiveNowFn());

  const ensureSlotState = (slot) => {
    const cid = Number(slot?.id ?? slot?.cookieId);
    if (!Number.isInteger(cid) || cid <= 0) return null;
    let entry = stateById.get(cid);
    if (!entry) {
      entry = {
        cookieId: cid, safeRps: baseSafeRps, strikes: 0, escalations: 0,
        wasCooling: Number(slot?.cooldownUntilMs || 0) > initNow, needsWakeupStagger: false
      };
      stateById.set(cid, entry);
      if (slot && typeof slot === 'object') slot.safeRps = entry.safeRps;
    }
    return entry;
  };
  for (const s of slotList) ensureSlotState(s);

  const resolveNow = (rawNow) => (
    rawNow !== undefined && rawNow !== null && Number.isFinite(Number(rawNow)) ? Number(rawNow) : Number(effectiveNowFn())
  );

  const syncCoolingStates = (rawNow = undefined) => {
    const now = resolveNow(rawNow);
    for (const slot of slotList) {
      const entry = ensureSlotState(slot);
      if (!entry) continue;
      const isCooling = Number(slot.cooldownUntilMs || 0) > now;
      if (isCooling) entry.wasCooling = true;
      else if (entry.wasCooling) { entry.wasCooling = false; entry.needsWakeupStagger = true; }
    }
  };

  const markSlotEnteredCooldown = (cookieId) => {
    const entry = stateById.get(Number(cookieId));
    if (!entry) return;
    entry.wasCooling = true;
    entry.needsWakeupStagger = true;
  };

  const getEffectiveCookieCount = (rawNow = undefined) => {
    const now = resolveNow(rawNow);
    let count = 0;
    for (const slot of slotList) if (isSlotEffective(slot, now)) count += 1;
    return count;
  };

  const computePhaseStaggerMs = ({ nowMs = undefined, cookieId = null } = {}) => {
    if (!enabled || activeShards <= 1) return 0;
    const now = resolveNow(nowMs);
    const kEffective = getEffectiveCookieCount(now);
    if (kEffective <= 0) return 0;
    const targetSlot = cookieId != null
      ? slotList.find((s) => Number(s.id) === Number(cookieId))
      : (slotList.find((s) => isSlotEffective(s, now)) || slotList[0]);
    const entry = targetSlot ? ensureSlotState(targetSlot) : null;
    const safeRps = entry ? entry.safeRps : baseSafeRps;
    const shardsPerCookie = Math.ceil(activeShards / kEffective);
    const stepMs = ((shardsPerCookie * 1000) / safeRps) / shardsPerCookie;
    const localRank = Math.floor(cleanShard / kEffective) % shardsPerCookie;
    const lightJitter = Math.round(clampRandom(effectiveRandomFn) * Math.min(75, Math.floor(stepMs * 0.15)));
    return Math.max(0, Math.round((localRank * stepMs) + lightJitter));
  };

  const getPacingConfig = (slot, { nowMs = undefined } = {}) => {
    if (!enabled || !slot) return null;
    const now = resolveNow(nowMs);
    syncCoolingStates(now);
    const entry = ensureSlotState(slot);
    if (!entry) return null;
    const kEffective = getEffectiveCookieCount(now);
    const shardsPerCookie = Math.ceil(activeShards / Math.max(1, kEffective));
    const perShardIntervalMs = (shardsPerCookie * 1000) / entry.safeRps;
    const baseMinMs = Math.max(1, Math.round(perShardIntervalMs * (1 - JITTER_RATIO)));
    const baseMaxMs = Math.max(baseMinMs, Math.round(perShardIntervalMs * (1 + JITTER_RATIO)));
    let wakeupStaggerMs = 0;
    if (Number(slot.cooldownUntilMs || 0) <= now && entry.needsWakeupStagger) {
      entry.needsWakeupStagger = false;
      const stepMs = perShardIntervalMs / shardsPerCookie;
      const localRank = activeShards > 1 && kEffective > 0 ? (Math.floor(cleanShard / kEffective) % shardsPerCookie) : 0;
      const wakeJitter = Math.max(1, Math.round(stepMs * (0.25 + (0.5 * clampRandom(effectiveRandomFn)))));
      wakeupStaggerMs = Math.round((localRank * stepMs) + wakeJitter);
    }
    return {
      pacingKey: `www_auth:cookie:${entry.cookieId}`,
      minMs: baseMinMs + wakeupStaggerMs, maxMs: baseMaxMs + wakeupStaggerMs,
      kEffective, shardsPerCookie, perShardIntervalMs, safeRps: entry.safeRps, wakeupStaggerMs
    };
  };

  const evaluateGuestOracleOutcome = (slot, { authOrganic = 0, guestOrganic = 0, nowMs = undefined } = {}) => {
    const entry = ensureSlotState(slot);
    if (!entry) return { triggered: false, failover: false, strikes: 0, escalations: 0, safeRps: baseSafeRps, ignored: true };
    const now = resolveNow(nowMs);
    const safeAuth = Math.max(0, Math.floor(Number(authOrganic) || 0));
    const safeGuest = Math.max(0, Math.floor(Number(guestOrganic) || 0));
    if (safeAuth > 0) {
      entry.strikes = 0;
      return { triggered: false, failover: false, strikes: 0, escalations: entry.escalations, safeRps: entry.safeRps };
    }
    if (Number(slot.cooldownUntilMs || 0) > now || slot.isEnabled === false || slot.expired || slot.degraded) {
      return { triggered: false, failover: false, strikes: entry.strikes, escalations: entry.escalations, safeRps: entry.safeRps, ignored: true };
    }
    if (safeGuest < GUEST_ORACLE_MIN_ORGANIC) {
      return { triggered: false, failover: false, strikes: entry.strikes, escalations: entry.escalations, safeRps: entry.safeRps };
    }
    entry.strikes += 1;
    if (entry.strikes < SOFT_BLOCK_STRIKE_THRESHOLD) {
      return { triggered: false, failover: false, strikes: entry.strikes, escalations: entry.escalations, safeRps: entry.safeRps };
    }
    entry.escalations += 1;
    const cooldownSec = SOFT_BLOCK_COOLDOWN_LADDER_SEC[Math.min(entry.escalations - 1, SOFT_BLOCK_COOLDOWN_LADDER_SEC.length - 1)];
    const nextSafeRps = Math.max(MIN_SAFE_RPS_PER_COOKIE, Number((entry.safeRps * 0.5).toFixed(4)));
    entry.safeRps = nextSafeRps;
    entry.strikes = 0;
    entry.wasCooling = true;
    entry.needsWakeupStagger = true;
    if (slot && typeof slot === 'object') slot.safeRps = nextSafeRps;
    return {
      triggered: true, failover: true, strikes: 0, escalations: entry.escalations,
      cooldownSec, nextSafeRps, safeRps: nextSafeRps
    };
  };

  return {
    enabled, activeShards, baseSafeRps, maxCumulativeCooldownWaitMs,
    getEffectiveCookieCount, syncCoolingStates, markSlotEnteredCooldown,
    computePhaseStaggerMs, getPacingConfig, evaluateGuestOracleOutcome
  };
}
