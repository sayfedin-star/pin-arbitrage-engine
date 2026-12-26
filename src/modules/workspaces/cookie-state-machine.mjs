/**
 * src/modules/workspaces/cookie-state-machine.mjs
 *
 * Layer-3 Pure Per-Cookie Zone-A Auth State-Machine SSOT (`<= 180 NL`, 0 SCCs, 0 SQL).
 * Consumed by BOTH `createShardCookiePoolSession` (`cookie-pool-session.mjs`) and
 * `createWorkspacePinterestAuthHooks` (`auth-session-guard.mjs`).
 */

import { isBreakerExemptResponse } from '../../core/pinterest/circuit-breaker-hosts.mjs';
import { UNHEALTHY_COOKIE_STATES, clampCooldownSec, toAuthTsMs } from './auth-session-sql.mjs';

export const DEFAULT_GUARD_TTL_MS = 15_000;
export const DEFAULT_VALID_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const TELEMETRY_FLUSH_EVERY_REQUESTS = 20;
const TELEMETRY_FLUSH_EVERY_MS = 10_000;
const CONSECUTIVE_412_EXPIRY_THRESHOLD = 3;
const CONSECUTIVE_429_COOLDOWN_THRESHOLD = 1;

const hasExplicitRetryAfter = (raw) => raw !== undefined && raw !== null && String(raw).trim() !== '';
const toNowMs = (raw) => (Number.isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : Date.now());

export function initCookieSlotState(target = {}, {
  cookieId = null, health = null, isEnabled = undefined, cooldownUntilMs = undefined, cookieCheckedAt = undefined, nowMs = Date.now()
} = {}) {
  const state = target && typeof target === 'object' ? target : {};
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
  Object.assign(state, {
    cookieId: cookieId ?? state.cookieId ?? state.id ?? null, isEnabled: resolvedEnabled,
    expired: resolvedExpired, expiredReason: resolvedExpired ? resolvedReason : null,
    degraded, degradedReason: degraded ? (resolvedReason || (!resolvedEnabled ? 'COOKIE_DISABLED' : 'VAULT_EXPIRED')) : null,
    expiredPersisted: normHealth !== null ? normHealth === 'expired' : Boolean(state.expiredPersisted),
    validatedPersisted,
    lastDbCheckedAtMs: initDbCheckedMs,
    lastValidRefreshAtMs: initValidRefreshMs,
    expiredAtMs: resolvedExpired ? (Math.max(0, Number(state.expiredAtMs) || 0) || toNowMs(nowMs)) : 0,
    expiredDbCheckedAtMs: resolvedExpired ? Math.max(Number(state.expiredDbCheckedAtMs) || 0, initDbCheckedMs) : 0,
    consecutive412Count: Math.max(0, Math.floor(Number(state.consecutive412Count) || 0)),
    consecutive429Count: Math.max(0, Math.floor(Number(state.consecutive429Count) || 0)),
    cooldownUntilMs: cooldownUntilMs !== undefined ? toAuthTsMs(cooldownUntilMs) : Math.max(0, Number(state.cooldownUntilMs) || 0),
    pendingRequests: Math.max(0, Math.floor(Number(state.pendingRequests) || 0)),
    guardCheckedAt: Math.max(0, Number(state.guardCheckedAt) || 0),
    lastFlushAt: Number.isFinite(Number(state.lastFlushAt)) && Number(state.lastFlushAt) > 0 ? Number(state.lastFlushAt) : toNowMs(nowMs)
  });
  return state;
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
    cooldownUntilMs: Number(state?.cooldownUntilMs || 0), pendingRequests: Number(state?.pendingRequests || 0)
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

export function applyCookieRequestSentTransition(state, {
  nowMs = Date.now(), lastFlushAt = null, trackTelemetry = true
} = {}) {
  const now = toNowMs(nowMs);
  if (trackTelemetry) state.pendingRequests = (Number(state.pendingRequests) || 0) + 1;
  const refFlushAt = lastFlushAt !== null && lastFlushAt !== undefined ? (Number(lastFlushAt) || 0) : (Number(state.lastFlushAt) || 0);
  const shouldFlushTelemetry = Boolean(trackTelemetry && (state.pendingRequests >= TELEMETRY_FLUSH_EVERY_REQUESTS || (now - refFlushAt) >= TELEMETRY_FLUSH_EVERY_MS));
  return { shouldFlushTelemetry };
}

export function applyCookieSuccessTransition(state, {
  nowMs = Date.now(), lastFlushAt = null, canPersistValid = true, trackTelemetry = true,
  validRefreshIntervalMs = DEFAULT_VALID_REFRESH_INTERVAL_MS
} = {}) {
  const now = toNowMs(nowMs);
  state.consecutive412Count = 0;
  state.consecutive429Count = 0;
  const slotHealthyForValid = Boolean(canPersistValid && !state.expired && !state.degraded && state.isEnabled !== false);
  const prevValidRefreshAtMs = Number(state.lastValidRefreshAtMs) || 0;
  const shouldPersistValid = Boolean(slotHealthyForValid && !state.validatedPersisted);
  let shouldRefreshValid = false;
  if (shouldPersistValid) {
    state.validatedPersisted = true;
    state.lastValidRefreshAtMs = now;
  } else if (slotHealthyForValid && state.validatedPersisted) {
    const rawInterval = Number(validRefreshIntervalMs);
    const intervalMs = Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : DEFAULT_VALID_REFRESH_INTERVAL_MS;
    if (prevValidRefreshAtMs <= 0 || (now - prevValidRefreshAtMs) >= intervalMs) {
      shouldRefreshValid = true;
      state.lastValidRefreshAtMs = now;
    }
  }
  if (trackTelemetry) state.pendingRequests = (Number(state.pendingRequests) || 0) + 1;
  const refFlushAt = lastFlushAt !== null && lastFlushAt !== undefined ? (Number(lastFlushAt) || 0) : (Number(state.lastFlushAt) || 0);
  const shouldFlushTelemetry = Boolean(trackTelemetry && (state.pendingRequests >= TELEMETRY_FLUSH_EVERY_REQUESTS || (now - refFlushAt) >= TELEMETRY_FLUSH_EVERY_MS));
  return { shouldPersistValid, shouldRefreshValid, prevValidRefreshAtMs, shouldFlushTelemetry };
}

export function recordCookieValidRefreshResult(state, prevValidRefreshAtMs = 0, ref = null, { syncDbCheckedAt = true } = {}) {
  if (!state || typeof state !== 'object') return;
  if (ref && ref.ok === false && !ref.skipped) {
    if (!state.expired && !state.degraded && state.isEnabled !== false) {
      state.lastValidRefreshAtMs = Math.max(0, Number(prevValidRefreshAtMs) || 0);
    }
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
    consecutive412Count: 0, expiredAtMs: Math.max(Number(state.expiredAtMs) || 0, now),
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

export function applyCookieFailureTransition(state, { status } = {}) {
  if (Number(status) !== 412) return { handledExpiry: false, shouldPersistExpired: false, consecutive412Count: Number(state.consecutive412Count || 0) };
  const nextCount = (Number(state.consecutive412Count) || 0) + 1;
  state.consecutive412Count = nextCount;
  if (nextCount >= CONSECUTIVE_412_EXPIRY_THRESHOLD) {
    const exp = applyCookieExpiredTransition(state, { reason: 'HTTP 412 login required (3 consecutive)', degradedReason: 'HTTP_412' });
    state.consecutive412Count = nextCount;
    return { handledExpiry: true, shouldPersistExpired: exp.shouldPersistExpired, reason: exp.reason, consecutive412Count: nextCount };
  }
  return { handledExpiry: false, shouldPersistExpired: false, consecutive412Count: nextCount };
}

export function applyCookieCooldownTransition(state, { status = 429, retryAfterSec, retryAfter, maxCooldownSec = undefined, url = '', nowMs = Date.now() } = {}) {
  const now = toNowMs(nowMs);
  const code = Number(status) || 429;
  const safeSec = clampCooldownSec(retryAfterSec, { maxCooldownSec });
  if (code === 403 && url && isBreakerExemptResponse(url, 403, 'AUTH_COOKIE')) {
    return { triggered: false, exempt: true, status: code, retryAfterSec: safeSec, cooldownUntilMs: Number(state.cooldownUntilMs || 0) };
  }
  const explicit = hasExplicitRetryAfter(retryAfter);
  if (code === 429) {
    state.consecutive429Count = (Number(state.consecutive429Count) || 0) + 1;
    if (!explicit && state.consecutive429Count < CONSECUTIVE_429_COOLDOWN_THRESHOLD) {
      return { triggered: false, exempt: false, status: code, retryAfterSec: safeSec, cooldownUntilMs: Number(state.cooldownUntilMs || 0) };
    }
  }
  const nextUntilMs = Math.max(Number(state.cooldownUntilMs) || 0, now + safeSec * 1000);
  state.cooldownUntilMs = nextUntilMs;
  return { triggered: true, exempt: false, status: code, retryAfterSec: safeSec, cooldownUntilMs: nextUntilMs };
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
      lastValidRefreshAtMs: 0,
      expiredAtMs: Math.max(Number(state.expiredAtMs) || 0, now),
      expiredDbCheckedAtMs: Math.max(Number(state.expiredDbCheckedAtMs) || 0, dbCheckedAtMs)
    });
    syncSlotCooldown(state, dbCdMs, now, false);
    return { changed: true, recovered: false, healthy: false };
  }
  if (health === 'valid' || health === 'untested') {
    if (state.expired) {
      const expFloorMs = (Number(state.expiredDbCheckedAtMs) || 0) || (Number(state.expiredAtMs) || 0);
      if (!(dbCheckedAtMs > 0 && dbCheckedAtMs > expFloorMs)) {
        syncSlotCooldown(state, dbCdMs, now, false);
        return { changed: false, recovered: false, healthy: false };
      }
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
