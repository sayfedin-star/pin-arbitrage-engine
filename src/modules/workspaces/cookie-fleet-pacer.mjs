/**
 * src/modules/workspaces/cookie-fleet-pacer.mjs
 *
 * Layer-3 Bidirectional AIMD RPS Controller (`[0.25, 6.0]` RPS), Dynamic `K_effective`
 * Per-Worker Pacer, Cookie-Aware Phase Stagger & Guest-Oracle Soft-Block SSOT (`<= 418 NL`, 0 SQL, 0 SCCs).
 */

import { AIMD_RPS_POLICY } from '../../lib/cookie-runtime-policy.mjs';
import { resolveGraduated429CooldownSec } from './auth-session-sql.mjs';

export const DEFAULT_MAX_CUMULATIVE_COOLDOWN_WAIT_MS = 600_000;
export const EXTENDED_COOLDOWN_MAX_SEC = 600;

const JITTER_RATIO = 0.1;
const GUEST_ORACLE_MIN_ORGANIC = 10;
const SOFT_BLOCK_STRIKE_THRESHOLD = 3;
const MIN_WORKER_PACING_RPS = 0.05;

const clampNum = (raw, fallback, min, max) => (raw === null || raw === undefined || raw === '' || !Number.isFinite(Number(raw)) ? fallback : Math.min(max, Math.max(min, Number(raw))));
const clampAimdRps = (raw, fallback = AIMD_RPS_POLICY.defaultRps) => Number(clampNum(raw, fallback, AIMD_RPS_POLICY.minRps, AIMD_RPS_POLICY.maxRps).toFixed(4));
const clampRandom = (fn) => { const r = Number(fn()); return Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0; };
const isSlotEffective = (slot, nowMs) => Boolean(slot && slot.isEnabled !== false && !slot.expired && !slot.degraded && Number(slot.cooldownUntilMs || 0) <= nowMs);

function computeP95Ms(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return 0;
  const sorted = samples.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1))];
}

/** Divides shared `aimd_target_rps` across active workers on that cookie with a `0.05` RPS floor. */
export function computePerWorkerPacingRps(aimdTargetRps, activeWorkersOnCookie = 1) {
  const safeRps = clampAimdRps(aimdTargetRps, AIMD_RPS_POLICY.defaultRps);
  return Math.max(MIN_WORKER_PACING_RPS, Number((safeRps / Math.max(1, Math.floor(Number(activeWorkersOnCookie) || 1))).toFixed(4)));
}

/** Records a pure wire-RTT latency sample into the 20-sample rolling window (`sorted[18]` = true p95) and proposes proactive `* 0.75` step-down (floored at `1.0 RPS`) when `p95 >= 5000ms`. */
export function recordSlotLatencyAndCheckStepDown(slot, latencyMs) {
  if (!slot || typeof slot !== 'object') return { hasFullWindow: false, p95Ms: 0, latencyStepDownTriggered: false, stepDownProposal: null };
  if (!Array.isArray(slot.recentLatenciesMs)) slot.recentLatenciesMs = [];
  const lat = Number(latencyMs);
  if (latencyMs !== undefined && latencyMs !== null && Number.isFinite(lat) && lat >= 0) {
    slot.recentLatenciesMs.push(lat);
    while (slot.recentLatenciesMs.length > AIMD_RPS_POLICY.latencyWindow) slot.recentLatenciesMs.shift();
  }
  const hasFullWindow = slot.recentLatenciesMs.length >= AIMD_RPS_POLICY.latencyWindow;
  const p95Ms = computeP95Ms(slot.recentLatenciesMs);
  if (hasFullWindow && p95Ms >= AIMD_RPS_POLICY.p95StepDownMs) {
    const curRps = clampAimdRps(slot.aimdTargetRps, AIMD_RPS_POLICY.defaultRps);
    const nextTargetRps = curRps <= AIMD_RPS_POLICY.latencyFloorRps
      ? curRps
      : Math.max(AIMD_RPS_POLICY.latencyFloorRps, clampAimdRps(curRps * AIMD_RPS_POLICY.proactiveFactor, AIMD_RPS_POLICY.latencyFloorRps));
    if (nextTargetRps < curRps) {
      slot.consecutiveHealthyCount = 0;
      slot.recentLatenciesMs = [];
      return {
        hasFullWindow, p95Ms, latencyStepDownTriggered: true,
        stepDownProposal: {
          action: 'proactive_step_down', shouldCas: true,
          expectedGeneration: Math.max(1, Math.floor(Number(slot.aimdGeneration) || 1)),
          nextTargetRps, nextStrikeCount: Math.max(0, Math.floor(Number(slot.backoffStrikeCount) || 0)),
          cooldownSec: 0, p95Ms, reason: 'aimd_latency_p95_step_down'
        }
      };
    }
    return { hasFullWindow, p95Ms, latencyStepDownTriggered: false, stepDownProposal: null };
  }
  return { hasFullWindow, p95Ms, latencyStepDownTriggered: false, stepDownProposal: null };
}

/** Evaluates AIMD additive recovery (`+0.15` every `20` OKs) & `60`-OK strike decay from the existing wire-RTT window without re-pushing or re-triggering step-down. */
export function evaluateAimdSuccessProposal(slot, { softBlockStrikes = 0 } = {}) {
  if (!slot || typeof slot !== 'object') return { action: 'none', shouldCas: false, p95Ms: 0 };
  const samples = Array.isArray(slot.recentLatenciesMs) ? slot.recentLatenciesMs : [];
  const hasFullWindow = samples.length >= AIMD_RPS_POLICY.latencyWindow;
  const p95Ms = computeP95Ms(samples);
  const nextHealthy = Math.max(0, Math.floor(Number(slot.consecutiveHealthyCount) || 0)) + 1;
  slot.consecutiveHealthyCount = nextHealthy;
  const curRps = clampAimdRps(slot.aimdTargetRps, AIMD_RPS_POLICY.defaultRps);
  const curStrikes = Math.max(0, Math.floor(Number(slot.backoffStrikeCount) || 0));
  const p95CeilingMs = curRps < AIMD_RPS_POLICY.defaultRps ? AIMD_RPS_POLICY.p95RecoveryMaxMs : AIMD_RPS_POLICY.p95HealthyCeilingMs;
  const canIncrease = Boolean(
    Math.max(0, Math.floor(Number(softBlockStrikes) || 0)) === 0 &&
    nextHealthy >= AIMD_RPS_POLICY.healthyWindow && (nextHealthy % AIMD_RPS_POLICY.healthyWindow === 0) &&
    hasFullWindow && p95Ms < p95CeilingMs
  );
  const rawNextRps = canIncrease ? clampAimdRps(curRps + AIMD_RPS_POLICY.additiveStepRps, curRps) : curRps;
  const nextTargetRps = (canIncrease && curRps < AIMD_RPS_POLICY.defaultRps && p95Ms >= AIMD_RPS_POLICY.p95HealthyCeilingMs)
    ? Math.min(AIMD_RPS_POLICY.defaultRps, rawNextRps) : rawNextRps;
  const rpsIncreased = nextTargetRps > curRps;
  const shouldDecay = curStrikes > 0 && nextHealthy >= AIMD_RPS_POLICY.strikeDecayHealthyWindow;
  if (!rpsIncreased && !shouldDecay) return { action: 'none', shouldCas: false, p95Ms };
  return {
    action: rpsIncreased && shouldDecay ? 'additive_increase_and_strike_decay' : (shouldDecay ? 'strike_decay' : 'additive_increase'),
    shouldCas: true, expectedGeneration: Math.max(1, Math.floor(Number(slot.aimdGeneration) || 1)),
    nextTargetRps, nextStrikeCount: shouldDecay ? 0 : curStrikes, cooldownSec: 0, p95Ms,
    reason: shouldDecay ? 'aimd_strike_decay' : 'aimd_additive_increase'
  };
}

/** Multiplicative AIMD backoff (`* 0.5`, floor `0.25`) + graduated cooldown on 429 or soft-block. */
export function evaluateAimd429Proposal(slot, { retryAfterSec = null, isSoftBlock = false } = {}) {
  const curRps = clampAimdRps(slot?.aimdTargetRps, AIMD_RPS_POLICY.defaultRps);
  const prevStrikes = Math.max(0, Math.floor(Number(slot?.backoffStrikeCount) || 0));
  return {
    action: isSoftBlock ? 'soft_block_backoff' : 'rate_limit_backoff',
    shouldCas: true, expectedGeneration: Math.max(1, Math.floor(Number(slot?.aimdGeneration) || 1)),
    nextTargetRps: clampAimdRps(curRps * AIMD_RPS_POLICY.backoffFactor, AIMD_RPS_POLICY.minRps),
    nextStrikeCount: prevStrikes + 1,
    cooldownSec: resolveGraduated429CooldownSec({ strikeCount: prevStrikes, retryAfterSec, isSoftBlock }),
    reason: isSoftBlock ? 'serp_soft_block_guest_oracle' : 'auth_rate_limit'
  };
}

function sleepWithSignal(ms, signal = null, sleepImpl = null) {
  const waitMs = Math.max(0, Math.floor(Number(ms) || 0));
  if (waitMs <= 0) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let onAbort = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    if (signal) { onAbort = () => finish(false); signal.addEventListener('abort', onAbort, { once: true }); }
    if (typeof sleepImpl === 'function') Promise.resolve(sleepImpl(waitMs, signal)).then(() => finish(!signal?.aborted), () => finish(false));
    else timer = setTimeout(() => finish(true), waitMs);
  });
}

/** Single-flight all-cooling sleep coalescer & cumulative wall-clock budget SSOT (`<= 600_000ms`). */
export function createCooldownWaitCoordinator({
  maxCumulativeWaitMs = DEFAULT_MAX_CUMULATIVE_COOLDOWN_WAIT_MS, nowFn = Date.now, sleepImpl = null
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
      if (signal) { onAbort = () => finish(false, true); signal.addEventListener('abort', onAbort, { once: true }); }
      wait.promise.then((ok) => finish(Boolean(ok && !signal?.aborted), Boolean(signal?.aborted)));
    });
  };

  return {
    get cumulativeWaitMs() { return cumulativeWaitMs; },
    async waitForCooldown({
      waitMs, requestedCapMs, wakeOffsetRaw = 0, targetUntilMs = 0, signal = null, onBeforeSleep = null, onWakeComplete = null
    } = {}) {
      if (signal?.aborted) return { ok: false, aborted: true, budgetExhausted: false, waitedMs: 0 };
      const cleanWaitMs = Math.max(0, Math.floor(Number(waitMs) || 0));
      const cleanReqCap = Math.max(0, Math.floor(Number(requestedCapMs) || 0));
      if (activeWait && !activeWait.done && activeWait.targetUntilMs <= targetUntilMs) {
        const estRem = Math.max(0, activeWait.startedAtMs + activeWait.totalWaitMs - Number(effectiveNowFn()));
        if (estRem <= cleanReqCap) {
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
      if (cleanWaitMs > effectiveMaxWaitMs) return { ok: false, aborted: false, budgetExhausted: cleanWaitMs > remainingBudgetMs, waitedMs: 0 };
      const totalWaitMs = cleanWaitMs + Math.min(Math.max(0, Math.floor(Number(wakeOffsetRaw) || 0)), Math.max(0, effectiveMaxWaitMs - cleanWaitMs));
      if (typeof onBeforeSleep === 'function') onBeforeSleep(totalWaitMs);
      const sleepController = new AbortController();
      const wait = { targetUntilMs, totalWaitMs, startedAtMs: Number(effectiveNowFn()), sleepController, waiters: 0, done: false, charged: false, promise: null };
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

/** Pure per-shard cookie fleet pacer managing dynamic `K_effective`, live `aimdTargetRps`, Guest-Oracle soft-blocks, and phase stagger. */
export function createCookieFleetPacer({
  slots = [], shardIndex = 0, fleetPacing = null, nowFn = Date.now, randomFn = Math.random
} = {}) {
  const cfg = fleetPacing && typeof fleetPacing === 'object' ? fleetPacing : null;
  const enabled = Boolean(cfg?.enabled === true);
  const cleanShard = Math.max(0, Math.floor(Number(shardIndex) || 0));
  const activeShards = Math.max(1, Math.floor(clampNum(cfg?.activeShards, 1, 1, 1000)));
  const baseSafeRps = clampAimdRps(cfg?.safeRpsPerCookie, AIMD_RPS_POLICY.defaultRps);
  const maxCumulativeCooldownWaitMs = Math.floor(clampNum(cfg?.maxCumulativeCooldownWaitMs, DEFAULT_MAX_CUMULATIVE_COOLDOWN_WAIT_MS, 0, DEFAULT_MAX_CUMULATIVE_COOLDOWN_WAIT_MS));
  const effectiveNowFn = typeof nowFn === 'function' ? nowFn : Date.now;
  const effectiveRandomFn = typeof randomFn === 'function' ? randomFn : Math.random;
  const slotList = Array.isArray(slots) ? slots : [];
  const stateById = new Map();
  const initNow = Number(effectiveNowFn());

  const ensureSlotState = (slot) => {
    const cid = Number(slot?.id ?? slot?.cookieId);
    if (!Number.isInteger(cid) || cid <= 0) return null;
    let entry = stateById.get(cid);
    const slotRps = slot?.aimdSyncedFromDb ? clampAimdRps(slot.aimdTargetRps, baseSafeRps) : clampAimdRps(cfg?.safeRpsPerCookie ?? slot?.aimdTargetRps, baseSafeRps);
    if (!entry) {
      entry = { cookieId: cid, safeRps: slotRps, strikes: 0, escalations: 0, wasCooling: Number(slot?.cooldownUntilMs || 0) > initNow, needsWakeupStagger: false };
      stateById.set(cid, entry);
      if (slot && typeof slot === 'object') { slot.aimdTargetRps = entry.safeRps; slot.safeRps = entry.safeRps; }
    } else if (slot && Number.isFinite(Number(slot.aimdTargetRps))) {
      entry.safeRps = clampAimdRps(slot.aimdTargetRps, entry.safeRps);
    }
    return entry;
  };
  for (const s of slotList) ensureSlotState(s);

  const resolveNow = (rawNow) => (rawNow !== undefined && rawNow !== null && Number.isFinite(Number(rawNow)) ? Number(rawNow) : Number(effectiveNowFn()));
  const syncSlotAimd = (slot) => { const entry = ensureSlotState(slot); if (entry && slot) { entry.safeRps = clampAimdRps(slot.aimdTargetRps, entry.safeRps); slot.safeRps = entry.safeRps; } };
  const getSoftBlockStrikes = (cookieId) => stateById.get(Number(cookieId))?.strikes || 0;
  const markSlotEnteredCooldown = (cookieId) => { const entry = stateById.get(Number(cookieId)); if (entry) { entry.wasCooling = true; entry.needsWakeupStagger = true; } };

  const syncCoolingStates = (rawNow = undefined) => {
    const now = resolveNow(rawNow);
    for (const slot of slotList) {
      const entry = ensureSlotState(slot);
      if (!entry) continue;
      if (Number(slot.cooldownUntilMs || 0) > now) entry.wasCooling = true;
      else if (entry.wasCooling) { entry.wasCooling = false; entry.needsWakeupStagger = true; }
    }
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
    const targetSlot = cookieId != null ? slotList.find((s) => Number(s.id) === Number(cookieId)) : (slotList.find((s) => isSlotEffective(s, now)) || slotList[0]);
    const safeRps = (targetSlot ? ensureSlotState(targetSlot)?.safeRps : null) ?? baseSafeRps;
    const shardsPerCookie = Math.ceil(activeShards / kEffective);
    const stepMs = (1000 / computePerWorkerPacingRps(safeRps, shardsPerCookie)) / shardsPerCookie;
    const localRank = Math.floor(cleanShard / kEffective) % shardsPerCookie;
    return Math.max(0, Math.round((localRank * stepMs) + Math.round(clampRandom(effectiveRandomFn) * Math.min(75, Math.floor(stepMs * 0.15)))));
  };

  const getPacingConfig = (slot, { nowMs = undefined, activeWorkersOnCookie = undefined } = {}) => {
    if (!enabled || !slot) return null;
    const now = resolveNow(nowMs);
    syncCoolingStates(now);
    const entry = ensureSlotState(slot);
    if (!entry) return null;
    const kEffective = getEffectiveCookieCount(now);
    const shardsPerCookie = (activeWorkersOnCookie !== undefined && Number(activeWorkersOnCookie) > 0)
      ? Math.max(1, Math.floor(Number(activeWorkersOnCookie))) : Math.ceil(activeShards / Math.max(1, kEffective));
    const workerRps = computePerWorkerPacingRps(entry.safeRps, shardsPerCookie);
    const perShardIntervalMs = 1000 / workerRps;
    const baseMinMs = Math.max(1, Math.round(perShardIntervalMs * (1 - JITTER_RATIO)));
    const baseMaxMs = Math.max(baseMinMs, Math.round(perShardIntervalMs * (1 + JITTER_RATIO)));
    let wakeupStaggerMs = 0;
    if (Number(slot.cooldownUntilMs || 0) <= now && entry.needsWakeupStagger) {
      entry.needsWakeupStagger = false;
      const stepMs = perShardIntervalMs / shardsPerCookie;
      const localRank = activeShards > 1 && kEffective > 0 ? (Math.floor(cleanShard / kEffective) % shardsPerCookie) : 0;
      wakeupStaggerMs = Math.round((localRank * stepMs) + Math.max(1, Math.round(stepMs * (0.25 + (0.5 * clampRandom(effectiveRandomFn))))));
    }
    return {
      pacingKey: `www_auth:cookie:${entry.cookieId}`, minMs: baseMinMs + wakeupStaggerMs, maxMs: baseMaxMs + wakeupStaggerMs,
      kEffective, shardsPerCookie, perShardIntervalMs, safeRps: entry.safeRps, aimdTargetRps: entry.safeRps, workerRps, wakeupStaggerMs
    };
  };

  const evaluateGuestOracleOutcome = (slot, {
    authOrganic = undefined, guestOrganic = undefined, strikeCount = undefined, isSoftBlock = true, reason = 'serp_soft_block_guest_oracle', nowMs = undefined
  } = {}) => {
    const entry = ensureSlotState(slot);
    if (!entry) return { triggered: false, failover: false, strikes: 0, escalations: 0, safeRps: baseSafeRps, ignored: true };
    const now = resolveNow(nowMs);
    if (strikeCount !== undefined && authOrganic === undefined && guestOrganic === undefined) {
      const n = Math.max(1, Math.floor(Number(strikeCount) || 1));
      if (n === 1) {
        const nextSafeRps = clampAimdRps(entry.safeRps * AIMD_RPS_POLICY.proactiveFactor, AIMD_RPS_POLICY.minRps);
        const shouldCas = nextSafeRps < entry.safeRps;
        return {
          triggered: false, failover: false, proactiveStepDown: true, strikes: 1, escalations: entry.escalations,
          nextSafeRps, safeRps: nextSafeRps, shouldCas,
          casProposal: shouldCas ? { action: 'proactive_step_down', shouldCas: true, expectedGeneration: Math.max(1, Math.floor(Number(slot.aimdGeneration) || 1)), nextTargetRps: nextSafeRps, nextStrikeCount: Math.max(0, Math.floor(Number(slot.backoffStrikeCount) || 0)), cooldownSec: 0, reason } : null
        };
      }
      if (n >= SOFT_BLOCK_STRIKE_THRESHOLD) {
        const prop = evaluateAimd429Proposal(slot, { retryAfterSec: null, isSoftBlock: Boolean(isSoftBlock) });
        entry.escalations += 1; entry.strikes = 0; entry.wasCooling = true; entry.needsWakeupStagger = true;
        return { triggered: true, failover: true, strikes: 0, escalations: entry.escalations, cooldownSec: prop.cooldownSec, nextSafeRps: prop.nextTargetRps, safeRps: prop.nextTargetRps, shouldCas: true, casProposal: prop };
      }
      return { triggered: false, failover: false, strikes: n, escalations: entry.escalations, safeRps: entry.safeRps };
    }
    const safeAuth = Math.max(0, Math.floor(Number(authOrganic) || 0));
    const safeGuest = Math.max(0, Math.floor(Number(guestOrganic ?? GUEST_ORACLE_MIN_ORGANIC) || 0));
    if (safeAuth > 0) { entry.strikes = 0; return { triggered: false, failover: false, strikes: 0, escalations: entry.escalations, safeRps: entry.safeRps }; }
    if (Number(slot.cooldownUntilMs || 0) > now || slot.isEnabled === false || slot.expired || slot.degraded) {
      return { triggered: false, failover: false, strikes: entry.strikes, escalations: entry.escalations, safeRps: entry.safeRps, ignored: true };
    }
    if (safeGuest < GUEST_ORACLE_MIN_ORGANIC) return { triggered: false, failover: false, strikes: entry.strikes, escalations: entry.escalations, safeRps: entry.safeRps };
    entry.strikes += 1;
    slot.consecutiveHealthyCount = 0;
    if (entry.strikes === 1) {
      const nextSafeRps = clampAimdRps(entry.safeRps * AIMD_RPS_POLICY.proactiveFactor, AIMD_RPS_POLICY.minRps);
      const shouldCas = nextSafeRps < entry.safeRps;
      return {
        triggered: false, failover: false, proactiveStepDown: true, strikes: 1, escalations: entry.escalations,
        nextSafeRps, safeRps: nextSafeRps, shouldCas,
        casProposal: shouldCas ? { action: 'proactive_step_down', shouldCas: true, expectedGeneration: Math.max(1, Math.floor(Number(slot.aimdGeneration) || 1)), nextTargetRps: nextSafeRps, nextStrikeCount: Math.max(0, Math.floor(Number(slot.backoffStrikeCount) || 0)), cooldownSec: 0, reason: 'serp_soft_block_proactive_step_down' } : null
      };
    }
    if (entry.strikes < SOFT_BLOCK_STRIKE_THRESHOLD) return { triggered: false, failover: false, strikes: entry.strikes, escalations: entry.escalations, safeRps: entry.safeRps };
    entry.escalations += 1;
    const cooldownSec = resolveGraduated429CooldownSec({ strikeCount: entry.escalations - 1, isSoftBlock: true });
    const nextSafeRps = clampAimdRps(entry.safeRps * AIMD_RPS_POLICY.backoffFactor, AIMD_RPS_POLICY.minRps);
    entry.strikes = 0; entry.wasCooling = true; entry.needsWakeupStagger = true;
    return {
      triggered: true, failover: true, strikes: 0, escalations: entry.escalations, cooldownSec, nextSafeRps, safeRps: nextSafeRps, shouldCas: true,
      casProposal: { action: 'soft_block_backoff', shouldCas: true, expectedGeneration: Math.max(1, Math.floor(Number(slot.aimdGeneration) || 1)), nextTargetRps: nextSafeRps, nextStrikeCount: Math.max(0, Math.floor(Number(slot.backoffStrikeCount) || 0)) + 1, cooldownSec, reason }
    };
  };

  return {
    enabled, activeShards, baseSafeRps, maxCumulativeCooldownWaitMs,
    syncSlotAimd, getSoftBlockStrikes, getEffectiveCookieCount, syncCoolingStates,
    markSlotEnteredCooldown, computePhaseStaggerMs, getPacingConfig, evaluateGuestOracleOutcome
  };
}
