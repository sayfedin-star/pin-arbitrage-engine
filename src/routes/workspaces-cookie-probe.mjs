/**
 * src/routes/workspaces-cookie-probe.mjs
 *
 * Live Zone-A Pinterest session cookie probe (`AbortSignal`-aware, 1x abortable 500ms 412 retry,
 * `authHooks` telemetry & 429 cooldown persistence) and per-cookie health persistence helper.
 * Persists strictly against `public.workspace_cookie_pool` (`WHERE id = $cookieId AND workspace_id = $wid`).
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import { CANONICAL_FINGERPRINT, parseRetryAfterSeconds, pinterestFetch } from '../core/pinterest/client.mjs';
import { extractRetryAfterHeader, isPinterestRateLimitedHeader } from '../core/pinterest/client-transport.mjs';
import { PINTEREST_ORIGINS } from '../lib/pinterest-hosts.mjs';
import { cancelResponseBody, readBoundedResponseJson } from '../lib/bounded-response.mjs';
import { redactSecrets } from '../http/security-and-response.mjs';
import {
  buildZoneAGuardTelemetry,
  createWorkspacePinterestAuthHooks,
  recordWorkspaceAuthCooldown
} from '../modules/workspaces/auth-session-guard.mjs';
import { getWorkspaceCookiePoolSummary } from '../modules/workspaces/cookie-pool.mjs';
import { persistPoolCookieProbeResult } from '../modules/workspaces/context.mjs';
import { normalizePinterestCookie, sleepAbortable } from '../utils.mjs';

const PINTEREST_COOKIE_PROBE_URL =
  `${PINTEREST_ORIGINS.WWW}/resource/UserHomefeedResource/get/?source_url=%2F&data=%7B%22options%22%3A%7B%22page_size%22%3A1%7D%2C%22context%22%3A%7B%7D%7D`;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PROBE_412_RETRY_DELAY_MS = 500;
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
  return {
    valid: false,
    inconclusive: true,
    aborted: true,
    status: 0,
    error: redactSecrets(rawMsg || 'PROBE_ABORTED')
  };
}

/**
 * Builds an abortable per-cookie timeout controller chained to an optional parent disconnect
 * signal, returning `{ signal, didTimeout, cleanup }` (`cleanup()` MUST be invoked in `finally`).
 */
export function createPerCookieProbeTimeoutSignal(parentSignal = null, timeoutMs = COOKIE_PROBE_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;
  const safeTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.round(Number(timeoutMs))
    : COOKIE_PROBE_TIMEOUT_MS;
  const onParentAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(parentSignal?.reason || new DOMException('Probe aborted by client disconnect.', 'AbortError'));
    }
  };
  if (parentSignal?.aborted) {
    onParentAbort();
  } else if (parentSignal && typeof parentSignal.addEventListener === 'function') {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = !controller.signal.aborted
    ? setTimeout(() => {
        timedOut = true;
        if (!controller.signal.aborted) {
          controller.abort(new DOMException(`Cookie probe timed out after ${safeTimeoutMs}ms.`, 'TimeoutError'));
        }
      }, safeTimeoutMs)
    : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  const cleanup = () => {
    if (timer !== null) clearTimeout(timer);
    if (parentSignal && typeof parentSignal.removeEventListener === 'function') {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  };
  return { signal: controller.signal, didTimeout: () => timedOut, cleanup };
}

function resolveProbeAuthHooks(options) {
  if (options?.authHooks && typeof options.authHooks === 'object') return options.authHooks;
  if (typeof options?.sql === 'function' && options?.workspaceId && options?.cookieId) {
    return createWorkspacePinterestAuthHooks({
      sql: options.sql,
      workspaceId: options.workspaceId,
      cookieId: options.cookieId,
      cookieSource: options.cookieSource || '',
      checkSharedGuard: false
    });
  }
  return null;
}

/**
 * Live probe against Pinterest `UserHomefeedResource`:
 * - Wires `authHooks` telemetry and persists `429` cooldown (`auth_cooldown_until` / CAS) when throttled.
 * - On a single `412` response, executes 1 abortable `500 ms` retry before classifying as `expired`
 *   (if the retry succeeds, returns `valid: true`; if it returns `412` again, marks `expired`).
 * - Forwards `options.signal` into both `pinterestFetch` and the abortable `500 ms` retry sleep.
 */
export async function defaultLivePinterestCookieProbe(rawCookie, options = {}) {
  const formatted = normalizePinterestCookie(rawCookie, { authFlag: 1 });
  if (!formatted || !formatted.includes('_auth=1')) {
    return { valid: false, inconclusive: false, status: 400, error: 'INVALID_COOKIE_FORMAT' };
  }
  const signal = options?.signal || null;
  if (signal?.aborted) return buildAbortedProbeResult(signal.reason);

  const retryDelayMs = (
    options?.retry412DelayMs !== undefined && options?.retry412DelayMs !== null
    && Number.isFinite(Number(options.retry412DelayMs)) && Number(options.retry412DelayMs) >= 0
  ) ? Number(options.retry412DelayMs) : PROBE_412_RETRY_DELAY_MS;
  const timeoutMs = (
    options?.timeoutMs !== undefined && options?.timeoutMs !== null
    && Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
  ) ? Number(options.timeoutMs) : COOKIE_PROBE_TIMEOUT_MS;

  const effectiveAuthHooks = resolveProbeAuthHooks(options);
  let cooldownNotifiedHook = false;
  let cooldownPersistedByHook = false;
  let requestSentTracked = false;
  const probeFetchAuthHooks = effectiveAuthHooks
    ? {
        getState: () => ({ blocked: false, degraded: false, expired: false, cooldownUntilMs: 0 }),
        checkLocalSlotReady: () => ({ blocked: false }),
        beforeAuthRequest: async () => ({ blocked: false }),
        onAuthRequestSent: async (info) => {
          requestSentTracked = true;
          await effectiveAuthHooks.onAuthRequestSent?.(info);
        },
        onAuthSuccess: async (info) => {
          await effectiveAuthHooks.onAuthSuccess?.(info);
        },
        onAuthCooldown: async (info) => {
          cooldownNotifiedHook = true;
          const cd = await effectiveAuthHooks.onAuthCooldown?.({
            ...info,
            reason: info?.reason || 'probe_http_429'
          });
          if (cd?.persisted === true) cooldownPersistedByHook = true;
          return cd;
        }
      }
    : null;

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
      requestSentTracked = false;
      let res;
      const startedAt = Date.now();
      try {
        res = await pinterestFetch(PINTEREST_COOKIE_PROBE_URL, {
          zone: 'AUTH_COOKIE',
          cookie: formatted,
          method: 'GET',
          redirect: 'manual',
          timeoutMs,
          skipCircuitBreaker: true,
          headers: buildCookieProbeHeaders(),
          ...(probeFetchAuthHooks ? { authHooks: probeFetchAuthHooks, deferAuthSuccess: true } : {}),
          ...(signal ? { signal } : {}),
          ...(typeof options?.fetchImpl === 'function' ? { fetchImpl: options.fetchImpl } : {})
        });
        const latencyMs = Math.max(0, Date.now() - startedAt);
        if (REDIRECT_STATUSES.has(res.status)) {
          await cancelResponseBody(res);
          if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
          const location = String(res.headers?.get?.('location') || '');
          if (/\/login\b|\/auth\b/i.test(location)) {
            return { valid: false, inconclusive: false, status: res.status, error: 'LOGIN_REDIRECT_SESSION_EXPIRED' };
          }
          return { valid: false, inconclusive: true, status: res.status, error: `HTTP_${res.status}_REDIRECT` };
        }
        if (res.status === 401) {
          await cancelResponseBody(res);
          if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
          return { valid: false, inconclusive: false, status: 401, error: 'HTTP_401_SESSION_EXPIRED' };
        }
        if (res.status === 412) {
          await cancelResponseBody(res);
          if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
          if (attempt === 0) {
            await sleepAbortable(retryDelayMs, signal, 'PROBE_ABORTED');
            continue;
          }
          return { valid: false, inconclusive: false, status: 412, error: 'HTTP_412_LOGIN_REQUIRED' };
        }
        const isRateLimitedHdr = isPinterestRateLimitedHeader(res);
        if (res.status === 429 || isRateLimitedHdr) {
          const retryAfter = extractRetryAfterHeader(res);
          const retryAfterSec = retryAfter ? parseRetryAfterSeconds(retryAfter, undefined) : undefined;
          await cancelResponseBody(res);
          if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
          if (effectiveAuthHooks && !cooldownNotifiedHook) {
            cooldownNotifiedHook = true;
            const cd = await effectiveAuthHooks.onAuthCooldown?.({
              status: 429,
              retryAfter: retryAfter || null,
              retryAfterSec,
              url: PINTEREST_COOKIE_PROBE_URL,
              reason: 'probe_http_429'
            });
            if (cd?.persisted === true) cooldownPersistedByHook = true;
          }
          return {
            valid: false,
            inconclusive: true,
            status: 429,
            rateLimited: true,
            retryAfter: retryAfter || null,
            ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
            cooldownPersisted: cooldownPersistedByHook,
            error: 'HTTP_429'
          };
        }
        if (!res.ok) {
          await cancelResponseBody(res);
          if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
          return { valid: false, inconclusive: true, status: res.status, error: `HTTP_${res.status}` };
        }
        const json = await readBoundedResponseJson(res, 1024 * 1024).catch(() => null);
        if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
        if (!json || typeof json !== 'object') {
          return { valid: false, inconclusive: true, status: res.status, error: 'INVALID_PROBE_JSON' };
        }
        const errHttp = Number(json?.resource_response?.error?.http_status || 0);
        if (errHttp === 401) {
          return { valid: false, inconclusive: false, status: 401, error: 'SESSION_EXPIRED' };
        }
        if (errHttp === 412) {
          if (attempt === 0) {
            await sleepAbortable(retryDelayMs, signal, 'PROBE_ABORTED');
            continue;
          }
          return { valid: false, inconclusive: false, status: 412, error: 'SESSION_EXPIRED' };
        }
        if (errHttp === 429) {
          if (effectiveAuthHooks && !cooldownNotifiedHook) {
            cooldownNotifiedHook = true;
            const cd = await effectiveAuthHooks.onAuthCooldown?.({
              status: 429,
              retryAfter: null,
              retryAfterSec: undefined,
              url: PINTEREST_COOKIE_PROBE_URL,
              reason: 'probe_json_429'
            });
            if (cd?.persisted === true) cooldownPersistedByHook = true;
          }
          return {
            valid: false,
            inconclusive: true,
            status: 429,
            rateLimited: true,
            retryAfter: null,
            cooldownPersisted: cooldownPersistedByHook,
            error: 'HTTP_429'
          };
        }
        if (errHttp === 403 || errHttp >= 500) {
          return { valid: false, inconclusive: true, status: errHttp, error: `HTTP_${errHttp}` };
        }
        await effectiveAuthHooks?.onAuthSuccess?.({
          status: res.status,
          url: PINTEREST_COOKIE_PROBE_URL,
          skipTelemetry: requestSentTracked,
          latencyMs
        });
        return { valid: true, inconclusive: false, status: res.status };
      } catch (err) {
        if (isFatalPgSqlError(err)) throw err;
        await cancelResponseBody(res);
        if (signal?.aborted || err?.name === 'AbortError') {
          return buildAbortedProbeResult(err || signal?.reason);
        }
        return { valid: false, inconclusive: true, status: 0, error: redactSecrets(err?.message || 'PROBE_NETWORK_ERROR') };
      }
    }
    return { valid: false, inconclusive: false, status: 412, error: 'HTTP_412_LOGIN_REQUIRED' };
  } finally {
    if (effectiveAuthHooks && typeof effectiveAuthHooks.flushTelemetry === 'function') {
      await effectiveAuthHooks.flushTelemetry();
    }
  }
}

export async function persistCookieProbeHealth(
  sql,
  workspaceId,
  cookieId,
  cookieHealth,
  cookieLastError,
  {
    preserveHealth = false,
    env = process.env,
    rateLimited = false,
    retryAfter = null,
    retryAfterSec = undefined,
    cooldownPersisted = false
  } = {}
) {
  const fallbackIso = new Date().toISOString();
  if (!sql || typeof sql !== 'function') {
    return {
      cookie: null,
      summary: null,
      checkedAt: preserveHealth ? null : fallbackIso,
      guestOnlyDiscovery: false,
      cookieHealth: preserveHealth ? 'untested' : cookieHealth,
      zoneAGuard: buildZoneAGuardTelemetry([])
    };
  }
  if (rateLimited && !cooldownPersisted && cookieId) {
    await recordWorkspaceAuthCooldown(sql, workspaceId, {
      cookieId,
      status: 429,
      ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
      ...(retryAfter ? { retryAfter } : {}),
      reason: cookieLastError || 'probe_http_429'
    });
  }
  const { cookie, summary: persistedSummary } = await persistPoolCookieProbeResult(sql, workspaceId, cookieId, {
    cookieHealth,
    cookieLastError,
    preserveHealth,
    env
  });
  const summary = persistedSummary || await getWorkspaceCookiePoolSummary(sql, workspaceId, { env });
  return {
    cookie,
    summary,
    checkedAt: preserveHealth
      ? (cookie?.cookie_checked_at ?? summary?.cookie_checked_at ?? null)
      : (cookie?.cookie_checked_at || summary?.cookie_checked_at || fallbackIso),
    guestOnlyDiscovery: Boolean(summary?.guest_only_discovery === true),
    cookieHealth: cookie?.cookie_health || summary?.cookie_health || (preserveHealth ? 'untested' : cookieHealth),
    zoneAGuard: summary?.zone_a_guard || buildZoneAGuardTelemetry([])
  };
}
