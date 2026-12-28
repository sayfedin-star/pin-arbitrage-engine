/**
 * src/modules/workspaces/cookie-state-machine.mjs
 *
 * Layer-3 Pure Per-Cookie Zone-A Auth, Bidirectional AIMD & Pool Classification SSOT (`<= 418 NL`, 0 SCCs, 0 SQL).
 * Consumed by the unified `createCookiePoolSession` runtime (`cookie-pool-session.mjs`).
 */

import { DEFAULT_GUARD_TTL_MS, AIMD_RPS_POLICY } from '../../lib/cookie-runtime-policy.mjs';
import { isBreakerExemptResponse } from '../../core/pinterest/circuit-breaker-hosts.mjs';
import {
  UNHEALTHY_COOKIE_STATES,
  buildPoolCookieSource,
  resolvePoolCookieId,
  isVaultSource,
  clampCooldownSec,
  resolveGraduated429CooldownSec,
  toAuthTsMs
} from './auth-session-sql.mjs';

export { DEFAULT_GUARD_TTL_MS };
export const DEFAULT_VALID_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const TELEMETRY_FLUSH_EVERY_REQUESTS = 20;
const TELEMETRY_FLUSH_EVERY_MS = 10_000;
const CONSECUTIVE_412_EXPIRY_THRESHOLD = 3;
const CONSECUTIVE_429_COOLDOWN_THRESHOLD = 1;

const hasExplicitRetryAfter = (raw) => raw !== undefined && raw !== null && String(raw).trim() !== '';
const toNowMs = (raw) => (Number.isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : Date.now());
const toNonNegInt = (raw, fallback = 0) => (Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Math.floor(Number(raw)) : fallback);
const toPositiveGen = (raw, fallback = 1) => (Number.isFinite(Number(raw)) && Number(raw) >= 1 ? Math.floor(Number(raw)) : fallback);
const clampAimdRps = (raw, fallback = AIMD_RPS_POLICY.defaultRps) => {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Number(Math.min(AIMD_RPS_POLICY.maxRps, Math.max(AIMD_RPS_POLICY.minRps, n)).toFixed(4)) : fallback;
};

export function initCookieSlotState(target = {}, {
  cookieId = null, health = null, isEnabled = undefined, cooldownUntilMs = undefined,
  cookieCheckedAt = undefined, aimdTargetRps = undefined, aimdGeneration = undefined,
  backoffStrikeCount = undefined, nowMs = Date.now()
} = {}) {
  const state = target && typeof target === 'object' ? target : {};
  const now = toNowMs(nowMs);
  const normHealth = typeof health === 'string' && health.trim() ? health.trim().toLowerCase() : null;
  const resolvedEnabled = isEnabled !== undefined ? Boolean(isEnabled) : state.isEnabled !== false;
  const resolvedExpired = normHealth !== null ? UNHEALTHY_COOKIE_STATES.has(normHealth) : (state.expired !== undefined ? Boolean(state.expired) : Boolean(state.degraded));
  const resolvedReason = normHealth !== null
    ? (normHealth === 'expired' ? 'VAULT_EXPIRED' : (normHealth === 'decrypt_failed' ? 'SECRET_DECRYPT_FAILED' : null))
    : (state.expiredReason || state.degradedReason || null);
  const degraded = !resolvedEnabled || resolvedExpired;
  const validatedPersisted = normHealth !== null ? normHealth === 'valid' : Boolean(state.validatedPersisted);
  const initDbCheckedMs = cookieCheckedAt !== undefined ? toAuthTsMs(cookieCheckedAt) : Math.max(0, Number(state.lastDbCheckedAtMs) || 0);
  const initValidRefreshMs = Math.max(Number(state.lastValidRefreshAtMs) || 0, validatedPersisted ? initDbCheckedMs : 0);
  const resolvedRps = clampAimdRps(aimdTargetRps ?? state.aimdTargetRps ?? state.safeRps, AIMD_RPS_POLICY.defaultRps);
  const hasExplicitAimd = aimdTargetRps !== undefined || aimdGeneration !== undefined || backoffStrikeCount !== undefined;
  Object.assign(state, {
    cookieId: cookieId ?? state.cookieId ?? state.id ?? null, isEnabled: resolvedEnabled,
    expired: resolvedExpired, expiredReason: resolvedExpired ? resolvedReason : null,
    degraded, degradedReason: degraded ? (resolvedReason || (!resolvedEnabled ? 'COOKIE_DISABLED' : 'VAULT_EXPIRED')) : null,
    expiredPersisted: normHealth !== null ? normHealth === 'expired' : Boolean(state.expiredPersisted),
    validatedPersisted, lastDbCheckedAtMs: initDbCheckedMs, lastValidRefreshAtMs: initValidRefreshMs,
    expiredAtMs: resolvedExpired ? (Math.max(0, Number(state.expiredAtMs) || 0) || now) : 0,
    expiredDbCheckedAtMs: resolvedExpired ? Math.max(Number(state.expiredDbCheckedAtMs) || 0, initDbCheckedMs) : 0,
    consecutive412Count: toNonNegInt(state.consecutive412Count, 0), consecutive429Count: toNonNegInt(state.consecutive429Count, 0),
    cooldownUntilMs: cooldownUntilMs !== undefined ? toAuthTsMs(cooldownUntilMs) : Math.max(0, Number(state.cooldownUntilMs) || 0),
    pendingRequests: toNonNegInt(state.pendingRequests, 0), guardCheckedAt: Math.max(0, Number(state.guardCheckedAt) || 0),
    lastFlushAt: Number.isFinite(Number(state.lastFlushAt)) && Number(state.lastFlushAt) > 0 ? Number(state.lastFlushAt) : now,
    aimdTargetRps: resolvedRps, safeRps: resolvedRps,
    aimdGeneration: toPositiveGen(aimdGeneration ?? state.aimdGeneration, 1),
    backoffStrikeCount: toNonNegInt(backoffStrikeCount ?? state.backoffStrikeCount, 0),
    consecutiveHealthyCount: toNonNegInt(state.consecutiveHealthyCount, 0),
    recentLatenciesMs: Array.isArray(state.recentLatenciesMs)
      ? state.recentLatenciesMs.filter((n) => Number.isFinite(Number(n)) && Number(n) >= 0).map(Number).slice(-AIMD_RPS_POLICY.latencyWindow)
      : [],
    aimdSyncedFromDb: Boolean(state.aimdSyncedFromDb || hasExplicitAimd)
  });
  return state;
}

export function buildStandaloneCookieSlot({
  wid = null, rawCookie = '', formattedCookie = '', cookieId = null, cookieSource = '',
  cookieHealth = null, cookieCheckedAt = undefined, cooldownUntilMs = undefined,
  authCooldownUntilMs = undefined, aimdTargetRps = undefined, aimdGeneration = undefined,
  backoffStrikeCount = undefined, authState = null, nowMs = Date.now()
} = {}) {
  const src = typeof cookieSource === 'string' ? cookieSource.trim() : '';
  const cid = resolvePoolCookieId(cookieId, src) || resolvePoolCookieId(authState?.cookieId, '');
  const effSrc = cid && wid ? buildPoolCookieSource(wid, cid) : src;
  const isVault = Boolean(cid && wid) || isVaultSource(effSrc);
  const cleanRaw = typeof rawCookie === 'string' ? rawCookie.trim() : '';
  const target = (authState && typeof authState === 'object') ? authState : {};
  const slot = initCookieSlotState(target, {
    cookieId: cid || target.cookieId || null,
    ...(cookieHealth != null ? { health: cookieHealth } : {}),
    ...(cookieCheckedAt !== undefined ? { cookieCheckedAt } : {}),
    ...(cooldownUntilMs !== undefined || authCooldownUntilMs !== undefined ? { cooldownUntilMs: cooldownUntilMs ?? authCooldownUntilMs } : {}),
    ...(aimdTargetRps !== undefined ? { aimdTargetRps } : {}),
    ...(aimdGeneration !== undefined ? { aimdGeneration } : {}),
    ...(backoffStrikeCount !== undefined ? { backoffStrikeCount } : {}),
    nowMs
  });
  slot.id = cid ?? slot.id ?? 0;
  if (cleanRaw) { slot.rawCookie = cleanRaw; slot.formattedCookie = formattedCookie || cleanRaw; }
  slot.source = effSrc;
  slot._isVault = isVault;
  slot._standalone = true;
  return slot;
}

export function snapshotCookieSlotState(state) {
  const isDisabled = state?.isEnabled === false;
  const expired = Boolean(state?.expired);
  const degraded = isDisabled || expired || Boolean(state?.degraded);
  return {
    cookieId: state?.cookieId ?? state?.id ?? null, isEnabled: !isDisabled, expired, degraded,
    degradedReason: degraded ? (state?.expiredReason || state?.degradedReason || (isDisabled ? 'COOKIE_DISABLED' : 'VAULT_EXPIRED')) : null,
    consecutive412Count: Number(state?.consecutive412Count || 0), consecutive429Count: Number(state?.consecutive429Count || 0),
    expiredPersisted: Boolean(state?.expiredPersisted), validatedPersisted: Boolean(state?.validatedPersisted),
    lastValidRefreshAtMs: Number(state?.lastValidRefreshAtMs || 0),
    cooldownUntilMs: Number(state?.cooldownUntilMs || 0), pendingRequests: Number(state?.pendingRequests || 0),
    aimdTargetRps: clampAimdRps(state?.aimdTargetRps, AIMD_RPS_POLICY.defaultRps),
    aimdGeneration: toPositiveGen(state?.aimdGeneration, 1),
    backoffStrikeCount: toNonNegInt(state?.backoffStrikeCount, 0),
    consecutiveHealthyCount: toNonNegInt(state?.consecutiveHealthyCount, 0),
    recentLatenciesMs: Array.isArray(state?.recentLatenciesMs) ? state.recentLatenciesMs.slice(-AIMD_RPS_POLICY.latencyWindow) : []
  };
}

export function evaluateCookieBeforeRequest(state, { nowMs = Date.now() } = {}) {
  const now = toNowMs(nowMs);
  const cookieId = state?.cookieId ?? state?.id ?? null;
  if (state?.isEnabled === false) return { blocked: true, status: 412, reason: state?.expiredReason || state?.degradedReason || 'COOKIE_DISABLED', disabled: true, cookieId };
  if (state?.expired || state?.degraded) return { blocked: true, status: 412, reason: state?.expiredReason || state?.degradedReason || 'AUTH_SESSION_EXPIRED_412', expired: Boolean(state?.expired), cookieId };
  if (Number(state?.cooldownUntilMs || 0) > now) return { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE', cooling: true, cookieId };
  return { blocked: false, cookieId };
}

export function applyCookieRequestSentTransition(state, { nowMs = Date.now(), lastFlushAt = null, trackTelemetry = true } = {}) {
  const now = toNowMs(nowMs);
  if (trackTelemetry) state.pendingRequests = (Number(state.pendingRequests) || 0) + 1;
  const refFlushAt = lastFlushAt !== null && lastFlushAt !== undefined ? (Number(lastFlushAt) || 0) : (Number(state.lastFlushAt) || 0);
  return { shouldFlushTelemetry: Boolean(trackTelemetry && (state.pendingRequests >= TELEMETRY_FLUSH_EVERY_REQUESTS || (now - refFlushAt) >= TELEMETRY_FLUSH_EVERY_MS)) };
}

export function applyCookieSuccessTransition(state, {
  nowMs = Date.now(), lastFlushAt = null, canPersistValid = true, trackTelemetry = true,
  validRefreshIntervalMs = DEFAULT_VALID_REFRESH_INTERVAL_MS
} = {}) {
  const now = toNowMs(nowMs);
  state.consecutive412Count = 0;
  state.consecutive429Count = 0;
  const slotHealthy = Boolean(canPersistValid && !state.expired && !state.degraded && state.isEnabled !== false);
  const prevValidRefreshAtMs = Number(state.lastValidRefreshAtMs) || 0;
  const shouldPersistValid = Boolean(slotHealthy && !state.validatedPersisted);
  let shouldRefreshValid = false;
  if (shouldPersistValid) {
    state.validatedPersisted = true;
    state.lastValidRefreshAtMs = now;
  } else if (slotHealthy && state.validatedPersisted) {
    const rawInt = Number(validRefreshIntervalMs);
    const intervalMs = Number.isFinite(rawInt) && rawInt > 0 ? rawInt : DEFAULT_VALID_REFRESH_INTERVAL_MS;
    if (prevValidRefreshAtMs <= 0 || (now - prevValidRefreshAtMs) >= intervalMs) { shouldRefreshValid = true; state.lastValidRefreshAtMs = now; }
  }
  if (trackTelemetry) state.pendingRequests = (Number(state.pendingRequests) || 0) + 1;
  const refFlushAt = lastFlushAt !== null && lastFlushAt !== undefined ? (Number(lastFlushAt) || 0) : (Number(state.lastFlushAt) || 0);
  const shouldFlushTelemetry = Boolean(trackTelemetry && (state.pendingRequests >= TELEMETRY_FLUSH_EVERY_REQUESTS || (now - refFlushAt) >= TELEMETRY_FLUSH_EVERY_MS));
  return { shouldPersistValid, shouldRefreshValid, prevValidRefreshAtMs, shouldFlushTelemetry };
}

export function recordCookieValidRefreshResult(state, prevValidRefreshAtMs = 0, ref = null, { syncDbCheckedAt = true } = {}) {
  if (!state || typeof state !== 'object') return;
  if (ref && ref.ok === false && !ref.skipped) {
    if (!state.expired && !state.degraded && state.isEnabled !== false) state.lastValidRefreshAtMs = Math.max(0, Number(prevValidRefreshAtMs) || 0);
    return;
  }
  if (syncDbCheckedAt && ref?.ok && ref.cookieCheckedAt) {
    const checkedMs = toAuthTsMs(ref.cookieCheckedAt);
    if (checkedMs > 0) state.lastDbCheckedAtMs = Math.max(Number(state.lastDbCheckedAtMs) || 0, checkedMs);
  }
}

export function applyCookieExpiredTransition(state, { reason = 'HTTP 401 session expired', degradedReason = null, nowMs = Date.now() } = {}) {
  const finalReason = reason || 'HTTP 401 session expired';
  const now = toNowMs(nowMs);
  Object.assign(state, {
    expired: true, expiredReason: finalReason, degraded: true, degradedReason: degradedReason || finalReason,
    consecutive412Count: 0, consecutiveHealthyCount: 0, recentLatenciesMs: [],
    expiredAtMs: Math.max(Number(state.expiredAtMs) || 0, now),
    expiredDbCheckedAtMs: Math.max(Number(state.expiredDbCheckedAtMs) || 0, Number(state.lastDbCheckedAtMs) || 0)
  });
  const shouldPersistExpired = !state.expiredPersisted;
  if (shouldPersistExpired) state.expiredPersisted = true;
  return { shouldPersistExpired, reason: finalReason };
}

export function recordCookieExpiryPersisted(state, res = null) {
  if (!state || typeof state !== 'object') return;
  if (res && res.ok === false && !res.skipped) { state.expiredPersisted = false; return; }
  const persistedMs = toAuthTsMs(res?.cookieCheckedAt);
  if (persistedMs > 0) {
    state.expiredDbCheckedAtMs = Math.max(Number(state.expiredDbCheckedAtMs) || 0, persistedMs);
    state.lastDbCheckedAtMs = Math.max(Number(state.lastDbCheckedAtMs) || 0, persistedMs);
  }
}

export function applyCookieFailureTransition(state, { status, nowMs = Date.now() } = {}) {
  if (Number(status) !== 412) return { handledExpiry: false, shouldPersistExpired: false, consecutive412Count: Number(state.consecutive412Count || 0) };
  state.consecutiveHealthyCount = 0;
  const nextCount = (Number(state.consecutive412Count) || 0) + 1;
  state.consecutive412Count = nextCount;
  if (nextCount >= CONSECUTIVE_412_EXPIRY_THRESHOLD) {
    const exp = applyCookieExpiredTransition(state, { reason: 'HTTP 412 login required (3 consecutive)', degradedReason: 'HTTP_412', nowMs });
    state.consecutive412Count = nextCount;
    return { handledExpiry: true, shouldPersistExpired: exp.shouldPersistExpired, reason: exp.reason, consecutive412Count: nextCount };
  }
  return { handledExpiry: false, shouldPersistExpired: false, consecutive412Count: nextCount };
}

export function applyCookieCooldownTransition(state, {
  status = 429, retryAfterSec = undefined, retryAfter = undefined,
  maxCooldownSec = undefined, isSoftBlock = false, url = '', nowMs = Date.now()
} = {}) {
  const now = toNowMs(nowMs);
  const code = Number(status) || 429;
  const hasExplicitSec = retryAfterSec !== undefined && retryAfterSec !== null && retryAfterSec !== '';
  const graduatedSec = resolveGraduated429CooldownSec({
    strikeCount: toNonNegInt(state?.backoffStrikeCount, 0),
    retryAfterSec: hasExplicitSec ? Number(retryAfterSec) : null,
    isSoftBlock: Boolean(isSoftBlock)
  });
  const safeSec = (maxCooldownSec !== undefined && maxCooldownSec !== null) ? clampCooldownSec(graduatedSec, { maxCooldownSec }) : graduatedSec;
  if (code === 403 && url && isBreakerExemptResponse(url, 403, 'AUTH_COOKIE')) {
    return { triggered: false, exempt: true, status: code, retryAfterSec: safeSec, cooldownUntilMs: Number(state.cooldownUntilMs || 0) };
  }
  if (code === 429) {
    state.consecutive429Count = (Number(state.consecutive429Count) || 0) + 1;
    if (!hasExplicitRetryAfter(retryAfter) && state.consecutive429Count < CONSECUTIVE_429_COOLDOWN_THRESHOLD) {
      return { triggered: false, exempt: false, status: code, retryAfterSec: safeSec, cooldownUntilMs: Number(state.cooldownUntilMs || 0) };
    }
  }
  state.consecutiveHealthyCount = 0;
  state.recentLatenciesMs = [];
  const nextUntilMs = Math.max(Number(state.cooldownUntilMs) || 0, now + safeSec * 1000);
  state.cooldownUntilMs = nextUntilMs;
  return { triggered: true, exempt: false, status: code, retryAfterSec: safeSec, cooldownUntilMs: nextUntilMs };
}

export function applyLocalAimdMutation(state, { aimdTargetRps, aimdGeneration, backoffStrikeCount, cooldownSec = 0, nowMs = Date.now() } = {}) {
  if (!state || typeof state !== 'object') return;
  const now = toNowMs(nowMs);
  if (aimdTargetRps !== undefined && aimdTargetRps !== null) {
    const rps = clampAimdRps(aimdTargetRps, state.aimdTargetRps ?? AIMD_RPS_POLICY.defaultRps);
    state.aimdTargetRps = rps;
    state.safeRps = rps;
  }
  if (aimdGeneration !== undefined && aimdGeneration !== null) state.aimdGeneration = toPositiveGen(aimdGeneration, state.aimdGeneration ?? 1);
  if (backoffStrikeCount !== undefined && backoffStrikeCount !== null) {
    const prevStrikes = toNonNegInt(state.backoffStrikeCount, 0);
    const nextStrikes = toNonNegInt(backoffStrikeCount, 0);
    state.backoffStrikeCount = nextStrikes;
    if (prevStrikes > 0 && nextStrikes === 0) state.consecutiveHealthyCount = 0;
  }
  const cdSec = Number(cooldownSec);
  if (Number.isFinite(cdSec) && cdSec > 0) state.cooldownUntilMs = Math.max(Number(state.cooldownUntilMs) || 0, now + Math.round(cdSec) * 1000);
}

export function reconcileCookieAimdSnapshot(state, row, { nowMs = Date.now(), forceAdopt = false, replaceCooldown = false, preserveHealthyWindow = false } = {}) {
  if (!state || typeof state !== 'object' || !row || typeof row !== 'object') return false;
  const now = toNowMs(nowMs);
  const hasGen = row.aimd_generation !== undefined && row.aimd_generation !== null && Number.isFinite(Number(row.aimd_generation));
  const hasRps = row.aimd_target_rps !== undefined && row.aimd_target_rps !== null && Number.isFinite(Number(row.aimd_target_rps));
  const hasStrikes = row.backoff_strike_count !== undefined && row.backoff_strike_count !== null && Number.isFinite(Number(row.backoff_strike_count));
  const dbGen = hasGen ? toPositiveGen(row.aimd_generation, 1) : null;
  const localGen = toPositiveGen(state.aimdGeneration, 1);
  const prevRps = clampAimdRps(state.aimdTargetRps, AIMD_RPS_POLICY.defaultRps);
  const prevStrikes = toNonNegInt(state.backoffStrikeCount, 0);
  const nextRps = hasRps ? clampAimdRps(row.aimd_target_rps, prevRps) : prevRps;
  const nextStrikes = hasStrikes ? toNonNegInt(row.backoff_strike_count, prevStrikes) : prevStrikes;
  const dbCooldownActive = row.auth_cooldown_until !== undefined && toAuthTsMs(row.auth_cooldown_until) > now;
  let changed = false;
  if (dbGen !== null && (forceAdopt || dbGen > localGen || (!state.aimdSyncedFromDb && dbGen >= localGen))) {
    state.aimdGeneration = dbGen;
    state.aimdSyncedFromDb = true;
    if (hasRps) { state.aimdTargetRps = nextRps; state.safeRps = nextRps; }
    if (hasStrikes) state.backoffStrikeCount = nextStrikes;
    if (dbGen > localGen && !preserveHealthyWindow) {
      const isRegression = (hasRps && nextRps < prevRps) || (hasStrikes && nextStrikes > prevStrikes) || dbCooldownActive;
      if (isRegression) { state.consecutiveHealthyCount = 0; state.recentLatenciesMs = []; }
      else if (prevStrikes > 0 && hasStrikes && nextStrikes < prevStrikes) state.consecutiveHealthyCount = 0;
    }
    changed = true;
  } else if (forceAdopt && (hasRps || hasStrikes)) {
    state.aimdSyncedFromDb = true;
    if (hasRps) { state.aimdTargetRps = nextRps; state.safeRps = nextRps; }
    if (hasStrikes) state.backoffStrikeCount = nextStrikes;
    changed = true;
  }
  if (row.auth_cooldown_until !== undefined) {
    const dbCdMs = toAuthTsMs(row.auth_cooldown_until);
    if (replaceCooldown) state.cooldownUntilMs = dbCdMs > now ? dbCdMs : 0;
    else if (dbCdMs > now) state.cooldownUntilMs = Math.max(Number(state.cooldownUntilMs) || 0, dbCdMs);
  }
  return changed;
}

function syncSlotCooldown(state, dbCdMs, now, clearIfLocalExpiredOrRecovered) {
  if (dbCdMs > now) state.cooldownUntilMs = dbCdMs;
  else if (clearIfLocalExpiredOrRecovered || (Number(state.cooldownUntilMs) || 0) <= now) state.cooldownUntilMs = 0;
}

export function reconcileCookieSlotWithDbRow(state, row, { nowMs = Date.now(), missingRowDisables = false } = {}) {
  const now = toNowMs(nowMs);
  if (!row || typeof row !== 'object') {
    if (missingRowDisables) {
      Object.assign(state, { isEnabled: false, degraded: true, degradedReason: state.expiredReason || 'COOKIE_DISABLED' });
      return { changed: true, recovered: false, healthy: false };
    }
    return { changed: false, recovered: false, healthy: state.isEnabled !== false && !state.expired && !state.degraded };
  }
  reconcileCookieAimdSnapshot(state, row, { nowMs: now, forceAdopt: false, replaceCooldown: false });
  if (row.is_enabled === false) {
    Object.assign(state, { isEnabled: false, degraded: true, degradedReason: 'COOKIE_DISABLED' });
    return { changed: true, recovered: false, healthy: false };
  }
  const wasUnhealthy = state.isEnabled === false || Boolean(state.expired) || Boolean(state.degraded);
  state.isEnabled = true;
  const health = String(row.cookie_health || '').trim().toLowerCase();
  const dbCdMs = toAuthTsMs(row.auth_cooldown_until);
  const dbCheckedAtMs = toAuthTsMs(row.cookie_checked_at);
  if (dbCheckedAtMs > 0) state.lastDbCheckedAtMs = Math.max(Number(state.lastDbCheckedAtMs) || 0, dbCheckedAtMs);
  if (UNHEALTHY_COOKIE_STATES.has(health)) {
    const reason = health === 'decrypt_failed' ? 'SECRET_DECRYPT_FAILED' : 'VAULT_EXPIRED';
    Object.assign(state, {
      expired: true, expiredReason: reason, degraded: true, degradedReason: reason, expiredPersisted: true,
      lastValidRefreshAtMs: 0, consecutiveHealthyCount: 0, recentLatenciesMs: [],
      expiredAtMs: Math.max(Number(state.expiredAtMs) || 0, now),
      expiredDbCheckedAtMs: Math.max(Number(state.expiredDbCheckedAtMs) || 0, dbCheckedAtMs)
    });
    syncSlotCooldown(state, dbCdMs, now, false);
    return { changed: true, recovered: false, healthy: false };
  }
  if (health === 'valid' || health === 'untested') {
    if (state.expired) {
      const expFloorMs = (Number(state.expiredDbCheckedAtMs) || 0) || (Number(state.expiredAtMs) || 0);
      if (!(dbCheckedAtMs > 0 && dbCheckedAtMs > expFloorMs)) { syncSlotCooldown(state, dbCdMs, now, false); return { changed: false, recovered: false, healthy: false }; }
    }
    Object.assign(state, {
      expired: false, expiredReason: null, degraded: false, degradedReason: null,
      expiredPersisted: false, expiredAtMs: 0, expiredDbCheckedAtMs: 0,
      consecutive412Count: 0, consecutive429Count: 0, validatedPersisted: health === 'valid',
      lastValidRefreshAtMs: health === 'valid' ? Math.max(Number(state.lastValidRefreshAtMs) || 0, dbCheckedAtMs) : 0
    });
    syncSlotCooldown(state, dbCdMs, now, wasUnhealthy);
    return { changed: true, recovered: wasUnhealthy, healthy: true };
  }
  syncSlotCooldown(state, dbCdMs, now, false);
  return { changed: false, recovered: false, healthy: !state.expired && !state.degraded };
}

export function classifyBlockedPoolSlots(slots, {
  nowMs = Date.now(), excludeIds = null, isSlotBreakerBlocked = () => false,
  maxCumulativeWaitMs = 600_000, cumulativeWaitMs = 0
} = {}) {
  const refNow = toNowMs(nowMs);
  const eligible = slots.filter((s) => s.isEnabled && !s.expired && !s.degraded);
  if (eligible.length === 0) return { soonest: null, blockedResult: { ok: false, degradedToGuest: true, allCooling: false, reason: 'cookie_unhealthy', status: 412, minCooldownUntilMs: 0 } };
  const cooling = eligible.filter((s) => Number(s.cooldownUntilMs || 0) > refNow);
  if (cooling.length === 0) {
    const anyBreaker = eligible.some((s) => !(excludeIds && excludeIds.has(s.id)) && isSlotBreakerBlocked(s, refNow))
      || eligible.every((s) => isSlotBreakerBlocked(s, refNow));
    return {
      soonest: null,
      blockedResult: anyBreaker
        ? { ok: false, degradedToGuest: false, allCooling: false, circuitBreakerOpen: true, reason: 'circuit_breaker_open', status: 503, minCooldownUntilMs: 0 }
        : { ok: false, degradedToGuest: false, allCooling: false, reason: 'exhausted_attempt_round', status: 429, minCooldownUntilMs: 0 }
    };
  }
  let soonest = cooling[0];
  for (const c of cooling) if (c.cooldownUntilMs < soonest.cooldownUntilMs) soonest = c;
  const minCooldownUntilMs = soonest.cooldownUntilMs;
  const waitMs = Math.max(0, minCooldownUntilMs - refNow);
  const remainingBudgetMs = Math.max(0, maxCumulativeWaitMs - cumulativeWaitMs);
  return {
    soonest, minCooldownUntilMs, waitMs,
    blockedResult: {
      ok: false, degradedToGuest: false, allCooling: true, cooldownBudgetExhausted: waitMs > remainingBudgetMs,
      reason: 'cooldown_active', status: 429, minCooldownUntilMs, cooldownUntil: new Date(minCooldownUntilMs).toISOString(), waitMs
    }
  };
}

export function buildPoolSessionTelemetry({
  workspaceId = null, shardIndex = 0, slots = [], activeCookieId = null,
  activeAimdTargetRps = AIMD_RPS_POLICY.defaultRps, workerPacingRps = AIMD_RPS_POLICY.defaultRps,
  cumulativeCooldownWaitMs = 0, nowMs = Date.now()
} = {}) {
  const now = toNowMs(nowMs);
  let [healthyCount, coolingCount, expiredCount] = [0, 0, 0];
  for (const s of slots) {
    if (s.expired || s.degraded || s.isEnabled === false) expiredCount += 1;
    else if (Number(s.cooldownUntilMs || 0) > now) coolingCount += 1;
    else healthyCount += 1;
  }
  return {
    workspaceId: workspaceId ?? null, shardIndex: Math.max(0, Math.floor(Number(shardIndex) || 0)),
    poolSize: slots.length, healthyCount, coolingCount, expiredCount,
    activeCookieId: activeCookieId ?? null,
    activeAimdTargetRps: clampAimdRps(activeAimdTargetRps, AIMD_RPS_POLICY.defaultRps),
    workerPacingRps: Number(workerPacingRps) || AIMD_RPS_POLICY.defaultRps,
    cumulativeCooldownWaitMs: Math.max(0, Number(cumulativeCooldownWaitMs) || 0),
    slots: slots.map(snapshotCookieSlotState)
  };
}
