/**
 * src/modules/workspaces/cookie-probe.mjs
 *
 * Layer-3 Canonical Zone-A Pinterest Session Cookie Pool Probe Service (`0` L4/L5/L6 imports).
 * Shared by GitHub Actions Fleet worker `scripts/probe-workspace-cookies.mjs` and test/opt-in
 * direct mode in `src/routes/workspaces-cookie-routes.mjs`.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { CANONICAL_FINGERPRINT, parseRetryAfterSeconds, pinterestFetch } from '../../core/pinterest/client.mjs';
import { extractRetryAfterHeader, isPinterestRateLimitedHeader } from '../../core/pinterest/client-transport.mjs';
import { PINTEREST_ORIGINS } from '../../lib/pinterest-hosts.mjs';
import { cancelResponseBody, readBoundedResponseJson } from '../../lib/bounded-response.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { Semaphore, normalizePinterestCookie, sleepAbortable } from '../../utils.mjs';
import {
  buildZoneAGuardTelemetry, createWorkspacePinterestAuthHooks, recordWorkspaceAuthCooldown
} from './auth-session-guard.mjs';
import {
  MAX_WORKSPACE_COOKIES, getWorkspaceCookiePoolSummary, loadWorkspaceCookiePool,
  resolvePoolCookieById
} from './cookie-pool.mjs';
import { persistPoolCookieProbeResult } from './context.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';

const PINTEREST_COOKIE_PROBE_URL =
  `${PINTEREST_ORIGINS.WWW}/resource/UserHomefeedResource/get/?source_url=%2F&data=%7B%22options%22%3A%7B%22page_size%22%3A1%7D%2C%22context%22%3A%7B%7D%7D`;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PROBE_412_RETRY_DELAY_MS = 500;

export const PROBE_CONCURRENCY_CAP = 4;
export const MAX_LIVE_PROBE_POOL_SIZE = MAX_WORKSPACE_COOKIES;
export const COOKIE_PROBE_TIMEOUT_MS = 8_000;

function buildCookieProbeHeaders() {
  return {
    'User-Agent': CANONICAL_FINGERPRINT.USER_AGENT,
    'X-App-Version': CANONICAL_FINGERPRINT.APP_VERSION,
    'Accept': 'application/json, text/javascript, */*, q=0.01',
    'Accept-Language': 'en-US,en;q=0.9',
    'X-Requested-With': 'XMLHttpRequest',
    'X-Pinterest-AppState': 'active',
    'X-Pinterest-PWS-Handler': 'www/index.js',
    'X-Pinterest-Source-Url': '/',
    'Referer': `${PINTEREST_ORIGINS.WWW}/`
  };
}

function buildAbortedProbeResult(reasonOrErr) {
  const rawMsg = typeof reasonOrErr === 'string' ? reasonOrErr : reasonOrErr?.message;
  return { valid: false, inconclusive: true, aborted: true, status: 0, error: redactSecrets(rawMsg || 'PROBE_ABORTED') };
}

export function createPerCookieProbeTimeoutSignal(parentSignal = null, timeoutMs = COOKIE_PROBE_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;
  const safeMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.round(Number(timeoutMs))
    : COOKIE_PROBE_TIMEOUT_MS;
  const onParentAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(parentSignal?.reason || new DOMException('Probe aborted by caller.', 'AbortError'));
    }
  };
  if (parentSignal?.aborted) onParentAbort();
  else if (parentSignal?.addEventListener) parentSignal.addEventListener('abort', onParentAbort, { once: true });
  const timer = !controller.signal.aborted
    ? setTimeout(() => {
        timedOut = true;
        if (!controller.signal.aborted) controller.abort(new DOMException(`Cookie probe timed out after ${safeMs}ms.`, 'TimeoutError'));
      }, safeMs)
    : null;
  if (timer?.unref) timer.unref();
  const cleanup = () => {
    if (timer !== null) clearTimeout(timer);
    if (parentSignal?.removeEventListener) parentSignal.removeEventListener('abort', onParentAbort);
  };
  return { signal: controller.signal, didTimeout: () => timedOut, cleanup };
}

function resolveProbeAuthHooks(options) {
  if (options?.authHooks && typeof options.authHooks === 'object') return options.authHooks;
  if (typeof options?.sql === 'function' && options?.workspaceId && options?.cookieId) {
    return createWorkspacePinterestAuthHooks({
      sql: options.sql, workspaceId: options.workspaceId, cookieId: options.cookieId,
      cookieSource: options.cookieSource || '', checkSharedGuard: false
    });
  }
  return null;
}

export async function defaultLivePinterestCookieProbe(rawCookie, options = {}) {
  const formatted = normalizePinterestCookie(rawCookie, { authFlag: 1 });
  if (!formatted || !formatted.includes('_auth=1')) {
    return { valid: false, inconclusive: false, status: 400, error: 'INVALID_COOKIE_FORMAT' };
  }
  const signal = options?.signal || null;
  if (signal?.aborted) return buildAbortedProbeResult(signal.reason);

  const retryDelayMs = (options?.retry412DelayMs !== undefined && options?.retry412DelayMs !== null
    && Number.isFinite(Number(options.retry412DelayMs)) && Number(options.retry412DelayMs) >= 0)
    ? Number(options.retry412DelayMs) : PROBE_412_RETRY_DELAY_MS;
  const timeoutMs = (options?.timeoutMs !== undefined && options?.timeoutMs !== null
    && Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0)
    ? Number(options.timeoutMs) : COOKIE_PROBE_TIMEOUT_MS;

  const effectiveAuthHooks = resolveProbeAuthHooks(options);
  let cooldownNotifiedHook = false;
  let cooldownPersistedByHook = false;
  let requestSentTracked = false;
  const notifyCooldownOnce = async (info) => {
    if (!effectiveAuthHooks || cooldownNotifiedHook) return;
    cooldownNotifiedHook = true;
    const cd = await effectiveAuthHooks.onAuthCooldown?.(info);
    if (cd?.persisted === true) cooldownPersistedByHook = true;
  };
  const probeFetchAuthHooks = effectiveAuthHooks ? {
    getState: () => ({ blocked: false, degraded: false, expired: false, cooldownUntilMs: 0 }),
    checkLocalSlotReady: () => ({ blocked: false }),
    beforeAuthRequest: async () => ({ blocked: false }),
    onAuthRequestSent: async (info) => {
      if (typeof effectiveAuthHooks.onAuthRequestSent === 'function') {
        requestSentTracked = true;
        await effectiveAuthHooks.onAuthRequestSent(info);
      }
    },
    onAuthSuccess: async (info) => { await effectiveAuthHooks.onAuthSuccess?.(info); },
    onAuthCooldown: async (info) => {
      cooldownNotifiedHook = true;
      const cd = await effectiveAuthHooks.onAuthCooldown?.({ ...info, reason: info?.reason || 'probe_http_429' });
      if (cd?.persisted === true) cooldownPersistedByHook = true;
      return cd;
    }
  } : null;

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
      requestSentTracked = false;
      let res;
      try {
        res = await pinterestFetch(PINTEREST_COOKIE_PROBE_URL, {
          zone: 'AUTH_COOKIE', cookie: formatted, method: 'GET', redirect: 'manual',
          timeoutMs, skipCircuitBreaker: true, headers: buildCookieProbeHeaders(),
          ...(probeFetchAuthHooks ? { authHooks: probeFetchAuthHooks, deferAuthSuccess: true } : {}),
          ...(signal ? { signal } : {}),
          ...(options?.env !== undefined ? { env: options.env } : {}),
          ...(typeof options?.fetchImpl === 'function' ? { fetchImpl: options.fetchImpl } : {})
        });
        if (REDIRECT_STATUSES.has(res.status)) {
          await cancelResponseBody(res);
          if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
          const loc = String(res.headers?.get?.('location') || '');
          return /\/login\b|\/auth\b/i.test(loc)
            ? { valid: false, inconclusive: false, status: res.status, error: 'LOGIN_REDIRECT_SESSION_EXPIRED' }
            : { valid: false, inconclusive: true, status: res.status, error: `HTTP_${res.status}_REDIRECT` };
        }
        if (res.status === 401) {
          await cancelResponseBody(res);
          return signal?.aborted ? buildAbortedProbeResult(signal.reason) : { valid: false, inconclusive: false, status: 401, error: 'HTTP_401_SESSION_EXPIRED' };
        }
        if (res.status === 412) {
          await cancelResponseBody(res);
          if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
          if (attempt === 0) { await sleepAbortable(retryDelayMs, signal, 'PROBE_ABORTED'); continue; }
          return { valid: false, inconclusive: false, status: 412, error: 'HTTP_412_LOGIN_REQUIRED' };
        }
        if (res.status === 429 || isPinterestRateLimitedHeader(res)) {
          const retryAfter = extractRetryAfterHeader(res);
          const retryAfterSec = retryAfter ? parseRetryAfterSeconds(retryAfter, undefined) : undefined;
          await cancelResponseBody(res);
          if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
          await notifyCooldownOnce({ status: 429, retryAfter: retryAfter || null, retryAfterSec, url: PINTEREST_COOKIE_PROBE_URL, reason: 'probe_http_429' });
          return {
            valid: false, inconclusive: true, status: 429, rateLimited: true,
            retryAfter: retryAfter || null, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
            cooldownPersisted: cooldownPersistedByHook, error: 'HTTP_429'
          };
        }
        if (!res.ok) {
          await cancelResponseBody(res);
          return signal?.aborted ? buildAbortedProbeResult(signal.reason) : { valid: false, inconclusive: true, status: res.status, error: `HTTP_${res.status}` };
        }
        const json = await readBoundedResponseJson(res, 1024 * 1024).catch(() => null);
        if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
        if (!json || typeof json !== 'object') return { valid: false, inconclusive: true, status: res.status, error: 'INVALID_PROBE_JSON' };
        const errHttp = Number(json?.resource_response?.error?.http_status || 0);
        if (errHttp === 401) return { valid: false, inconclusive: false, status: 401, error: 'SESSION_EXPIRED' };
        if (errHttp === 412) {
          if (attempt === 0) { await sleepAbortable(retryDelayMs, signal, 'PROBE_ABORTED'); continue; }
          return { valid: false, inconclusive: false, status: 412, error: 'SESSION_EXPIRED' };
        }
        if (errHttp === 429) {
          await notifyCooldownOnce({ status: 429, retryAfter: null, retryAfterSec: undefined, url: PINTEREST_COOKIE_PROBE_URL, reason: 'probe_json_429' });
          return { valid: false, inconclusive: true, status: 429, rateLimited: true, retryAfter: null, cooldownPersisted: cooldownPersistedByHook, error: 'HTTP_429' };
        }
        if (errHttp === 403 || errHttp >= 500) return { valid: false, inconclusive: true, status: errHttp, error: `HTTP_${errHttp}` };
        await effectiveAuthHooks?.onAuthSuccess?.({ status: res.status, url: PINTEREST_COOKIE_PROBE_URL, skipTelemetry: requestSentTracked });
        return { valid: true, inconclusive: false, status: res.status };
      } catch (err) {
        if (isFatalPgSqlError(err) || err?.code === 'VPS_AUTH_COOKIE_EGRESS_BLOCKED') throw err;
        await cancelResponseBody(res);
        if (signal?.aborted || err?.name === 'AbortError') return buildAbortedProbeResult(err || signal?.reason);
        return { valid: false, inconclusive: true, status: 0, error: redactSecrets(err?.message || 'PROBE_NETWORK_ERROR') };
      }
    }
    return { valid: false, inconclusive: false, status: 412, error: 'HTTP_412_LOGIN_REQUIRED' };
  } finally {
    if (typeof effectiveAuthHooks?.flushTelemetry === 'function') await effectiveAuthHooks.flushTelemetry();
  }
}

function normalizePersistProbeArgs(cookieHealthOrOutcome, cookieLastError, opts) {
  if (cookieHealthOrOutcome && typeof cookieHealthOrOutcome === 'object') {
    const merged = (cookieLastError && typeof cookieLastError === 'object')
      ? { ...cookieHealthOrOutcome, ...cookieLastError } : cookieHealthOrOutcome;
    const rateLimited = Number(merged.status) === 429 || merged.rateLimited === true;
    const hasExplicitHealth = typeof merged.cookieHealth === 'string' && merged.cookieHealth.trim().length > 0;
    const isValid = Boolean(merged.valid);
    const preserveHealth = merged.preserveHealth !== undefined
      ? Boolean(merged.preserveHealth) : (!hasExplicitHealth && !isValid && (merged.inconclusive === true || rateLimited));
    const cookieHealth = hasExplicitHealth ? merged.cookieHealth.trim() : (isValid ? 'valid' : 'expired');
    const rawErr = hasExplicitHealth ? (merged.cookieLastError ?? null)
      : (isValid ? null : (merged.cookieLastError ?? merged.error ?? (preserveHealth ? 'PROBE_INCONCLUSIVE' : 'SESSION_EXPIRED')));
    return {
      cookieHealth, cookieLastError: rawErr != null ? redactSecrets(String(rawErr)).slice(0, 128) : null,
      preserveHealth, env: merged.env ?? process.env, rateLimited,
      retryAfter: merged.retryAfter ?? null, retryAfterSec: merged.retryAfterSec,
      cooldownPersisted: merged.cooldownPersisted === true
    };
  }
  const safeOpts = (opts && typeof opts === 'object') ? opts : {};
  return {
    cookieHealth: cookieHealthOrOutcome, cookieLastError: cookieLastError ?? null,
    preserveHealth: Boolean(safeOpts.preserveHealth), env: safeOpts.env ?? process.env,
    rateLimited: Boolean(safeOpts.rateLimited), retryAfter: safeOpts.retryAfter ?? null,
    retryAfterSec: safeOpts.retryAfterSec, cooldownPersisted: safeOpts.cooldownPersisted === true
  };
}

export async function persistCookieProbeHealth(
  sql, workspaceId, cookieId, cookieHealthOrOutcome, cookieLastError = null, opts = {}
) {
  const {
    cookieHealth, cookieLastError: lastError, preserveHealth, env,
    rateLimited, retryAfter, retryAfterSec, cooldownPersisted
  } = normalizePersistProbeArgs(cookieHealthOrOutcome, cookieLastError, opts);
  const fallbackIso = new Date().toISOString();
  if (!sql || typeof sql !== 'function') {
    return {
      cookie: null, summary: null, checkedAt: preserveHealth ? null : fallbackIso,
      guestOnlyDiscovery: false, cookieHealth: preserveHealth ? 'untested' : cookieHealth,
      zoneAGuard: buildZoneAGuardTelemetry([])
    };
  }
  if (rateLimited && !cooldownPersisted && cookieId) {
    await recordWorkspaceAuthCooldown(sql, workspaceId, {
      cookieId, status: 429, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
      ...(retryAfter ? { retryAfter } : {}), reason: lastError || 'probe_http_429'
    });
  }
  const { cookie, summary: persistedSummary } = await persistPoolCookieProbeResult(sql, workspaceId, cookieId, {
    cookieHealth, cookieLastError: lastError, preserveHealth, env
  });
  const summary = persistedSummary || await getWorkspaceCookiePoolSummary(sql, workspaceId, { env });
  return {
    cookie, summary,
    checkedAt: preserveHealth
      ? (cookie?.cookie_checked_at ?? summary?.cookie_checked_at ?? null)
      : (cookie?.cookie_checked_at || summary?.cookie_checked_at || fallbackIso),
    guestOnlyDiscovery: Boolean(summary?.guest_only_discovery === true),
    cookieHealth: cookie?.cookie_health || summary?.cookie_health || (preserveHealth ? 'untested' : cookieHealth),
    zoneAGuard: summary?.zone_a_guard || buildZoneAGuardTelemetry([])
  };
}

function resolveEffectiveTimeoutMs(timeoutMs, env) {
  const raw = timeoutMs ?? env?.PINTEREST_COOKIE_PROBE_TIMEOUT_MS;
  return (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw)) && Number(raw) > 0)
    ? Math.round(Number(raw)) : COOKIE_PROBE_TIMEOUT_MS;
}

async function probeResolvedSlot({ sql, numericWid, env, resolved, probeFn, parentSignal, timeoutMs }) {
  const { signal, didTimeout, cleanup } = createPerCookieProbeTimeoutSignal(parentSignal, timeoutMs);
  try {
    if (parentSignal?.aborted || (signal.aborted && !didTimeout())) {
      const summary = await getWorkspaceCookiePoolSummary(sql, numericWid, { env });
      return { aborted: true, isValid: false, inconclusive: true, isDecryptFail: false, cookie: null, summary, targetHealth: null, cookieLastError: null, checkedAt: null };
    }
    if (!resolved || resolved.decryptFailed || !resolved.hasCookie) {
      const isDecryptFail = Boolean(resolved?.decryptFailed);
      const lastError = isDecryptFail ? (resolved.errorCode || 'SECRET_DECRYPT_FAILED') : 'NO_COOKIE_CONFIGURED';
      const health = isDecryptFail ? 'decrypt_failed' : 'missing';
      const probeSaved = resolved?.cookieId
        ? await persistCookieProbeHealth(sql, numericWid, resolved.cookieId, health, lastError, { env })
        : { cookie: null, summary: await getWorkspaceCookiePoolSummary(sql, numericWid, { env }), checkedAt: new Date().toISOString() };
      return {
        aborted: false, isValid: false, inconclusive: false, isDecryptFail,
        targetHealth: health, cookieLastError: lastError, checkedAt: probeSaved.checkedAt,
        cookie: probeSaved.cookie, summary: probeSaved.summary
      };
    }
    const authHooks = (typeof sql === 'function' && resolved.cookieId)
      ? createWorkspacePinterestAuthHooks({
          sql, workspaceId: numericWid, cookieId: resolved.cookieId, cookieSource: resolved.source,
          cookieHealth: resolved.cookieHealth, cookieCheckedAt: resolved.cookieCheckedAt, checkSharedGuard: false
        }) : null;
    let probeRes;
    try {
      probeRes = await probeFn(resolved.rawCookie, {
        sql, workspaceId: numericWid, cookieId: resolved.cookieId, cookieSource: resolved.source, env,
        formattedCookie: normalizePinterestCookie(resolved.rawCookie, { authFlag: 1 }),
        ...(authHooks ? { authHooks } : {}), signal
      });
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      if (parentSignal?.aborted) probeRes = { valid: false, inconclusive: true, aborted: true, status: 0, error: 'PROBE_ABORTED' };
      else if (didTimeout() || err?.name === 'TimeoutError') probeRes = { valid: false, inconclusive: true, aborted: false, status: 0, error: 'PROBE_TIMEOUT' };
      else if (signal.aborted || err?.name === 'AbortError') probeRes = { valid: false, inconclusive: true, aborted: true, status: 0, error: 'PROBE_ABORTED' };
      else throw err;
    }
    if (parentSignal?.aborted || (probeRes?.aborted === true && !didTimeout())) {
      const summary = await getWorkspaceCookiePoolSummary(sql, numericWid, { env });
      return { aborted: true, isValid: false, inconclusive: true, isDecryptFail: false, cookie: null, summary, targetHealth: null, cookieLastError: null, checkedAt: null };
    }
    if (didTimeout() && probeRes?.aborted === true) {
      probeRes = { valid: false, inconclusive: true, aborted: false, status: 0, error: 'PROBE_TIMEOUT' };
    }
    const isRateLimited = Number(probeRes?.status) === 429 || probeRes?.rateLimited === true;
    const isValid = Boolean(probeRes?.valid);
    const isInconclusive = !isValid && (probeRes?.inconclusive === true || isRateLimited);
    const targetHealth = isValid ? 'valid' : 'expired';
    const cookieLastError = isValid
      ? null : redactSecrets(String(probeRes?.error || (isInconclusive ? 'PROBE_INCONCLUSIVE' : 'SESSION_EXPIRED'))).slice(0, 128);
    const probeSaved = await persistCookieProbeHealth(sql, numericWid, resolved.cookieId, targetHealth, cookieLastError, {
      preserveHealth: isInconclusive, env, rateLimited: isRateLimited,
      retryAfter: probeRes?.retryAfter ?? null, retryAfterSec: probeRes?.retryAfterSec,
      cooldownPersisted: probeRes?.cooldownPersisted === true
    });
    return {
      aborted: false, isValid, inconclusive: isInconclusive, isDecryptFail: false,
      targetHealth, cookieLastError, checkedAt: probeSaved.checkedAt,
      cookie: probeSaved.cookie, summary: probeSaved.summary, cookieHealth: probeSaved.cookieHealth
    };
  } finally {
    cleanup();
  }
}

export async function executeWorkspaceCookiePoolProbe(sql, {
  workspaceId, targetCookieId = null, env = process.env, probeFn = null, signal = null,
  timeoutMs = null, concurrency = PROBE_CONCURRENCY_CAP, maxPoolSize = MAX_LIVE_PROBE_POOL_SIZE,
  preloadedTarget = undefined, preloadedPool = undefined
} = {}) {
  const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const resolvedProbeFn = typeof probeFn === 'function' ? probeFn : defaultLivePinterestCookieProbe;
  const resolvedTimeoutMs = resolveEffectiveTimeoutMs(timeoutMs, env);
  const safeConcurrency = Math.max(1, Math.min(PROBE_CONCURRENCY_CAP, Math.floor(Number(concurrency) || PROBE_CONCURRENCY_CAP)));
  const safeMaxPool = Math.max(1, Math.min(MAX_LIVE_PROBE_POOL_SIZE, Math.floor(Number(maxPoolSize) || MAX_LIVE_PROBE_POOL_SIZE)));

  if (targetCookieId !== null && targetCookieId !== undefined && targetCookieId !== '') {
    const cid = parsePositiveWorkspaceId(targetCookieId);
    if (!cid) return { ok: false, invalidTarget: true, notFound: false, workspaceId: numericWid, targetCookieId: null, results: [] };
    const target = preloadedTarget !== undefined ? preloadedTarget : await resolvePoolCookieById(sql, numericWid, cid, { env });
    if (!target) {
      return { ok: false, notFound: true, workspaceId: numericWid, targetCookieId: cid, probedCount: 0, validCount: 0, expiredCount: 0, inconclusiveCount: 0, decryptFailedCount: 0, results: [] };
    }
    const out = await probeResolvedSlot({ sql, numericWid, env, resolved: target, probeFn: resolvedProbeFn, parentSignal: signal, timeoutMs: resolvedTimeoutMs });
    const summary = out.summary || await getWorkspaceCookiePoolSummary(sql, numericWid, { env });
    const item = out.aborted ? null : {
      cookie_id: Number(target.id), label: target.label || '', is_valid: out.isValid, inconclusive: out.inconclusive,
      cookie_health: out.cookie?.cookie_health || out.targetHealth || target.cookieHealth || 'untested',
      cookie_checked_at: out.cookie?.cookie_checked_at || out.checkedAt || null,
      cookie_last_error: out.cookie?.cookie_last_error ?? out.cookieLastError ?? null
    };
    return {
      ok: true, found: true, workspaceId: numericWid, targetCookieId: cid, aborted: out.aborted,
      isValid: out.isValid, inconclusive: out.inconclusive, isDecryptFail: out.isDecryptFail,
      targetHealth: out.targetHealth, cookieLastError: out.cookieLastError, checkedAt: out.checkedAt,
      cookieHealth: out.cookieHealth || out.targetHealth, cookie: out.cookie, summary, results: item ? [item] : [],
      probedCount: item ? 1 : 0, validCount: item?.is_valid ? 1 : 0,
      expiredCount: item && !item.is_valid && !item.inconclusive && !out.isDecryptFail ? 1 : 0,
      inconclusiveCount: item?.inconclusive ? 1 : 0, decryptFailedCount: item && out.isDecryptFail ? 1 : 0
    };
  }

  const pool = preloadedPool || await loadWorkspaceCookiePool(sql, numericWid, { env, enabledOnly: true });
  const targets = [...(pool.cookies || []), ...(pool.decryptFailedCookies || [])]
    .sort((a, b) => Number(a.id) - Number(b.id)).slice(0, safeMaxPool);
  const probeSem = new Semaphore(safeConcurrency);
  const results = [];
  await Promise.all(targets.map((slot) => probeSem.run(async () => {
    if (signal?.aborted) return;
    const out = await probeResolvedSlot({ sql, numericWid, env, resolved: slot, probeFn: resolvedProbeFn, parentSignal: signal, timeoutMs: resolvedTimeoutMs });
    if (out.aborted || signal?.aborted) return;
    const fallbackHealth = slot.decryptFailed ? 'decrypt_failed' : (out.isValid ? 'valid' : (out.inconclusive ? (slot.cookieHealth || 'untested') : 'expired'));
    results.push({
      cookie_id: Number(slot.id), label: slot.label || '', is_valid: out.isValid, inconclusive: out.inconclusive,
      cookie_health: out.cookie?.cookie_health || fallbackHealth,
      cookie_checked_at: out.cookie?.cookie_checked_at || null,
      cookie_last_error: out.cookie?.cookie_last_error ?? (slot.decryptFailed ? (slot.errorCode || 'SECRET_DECRYPT_FAILED') : null)
    });
  })));
  results.sort((a, b) => a.cookie_id - b.cookie_id);
  const summary = await getWorkspaceCookiePoolSummary(sql, numericWid, { env });
  const allDecryptFailed = (pool.cookies?.length || 0) === 0 && Number(pool.decryptFailedCount || 0) > 0;
  return {
    ok: true, workspaceId: numericWid, targetCookieId: null, aborted: Boolean(signal?.aborted),
    isValid: results.some((r) => r.is_valid),
    inconclusive: results.length > 0 && results.every((r) => r.inconclusive),
    allDecryptFailed, firstDecryptError: pool.firstDecryptError || null, summary, results,
    probedCount: results.length, validCount: results.filter((r) => r.is_valid).length,
    expiredCount: results.filter((r) => !r.is_valid && !r.inconclusive && r.cookie_health === 'expired').length,
    inconclusiveCount: results.filter((r) => r.inconclusive).length,
    decryptFailedCount: results.filter((r) => r.cookie_health === 'decrypt_failed').length
  };
}
