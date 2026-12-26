/**
 * src/routes/workspaces-cookie-probe.mjs
 *
 * Pure-return live Zone-A Pinterest session cookie probe (`0` DB writes, `AbortSignal`-aware)
 * and authoritative single-write per-cookie health persistence helper (`< 140 LOC`).
 * Persists strictly against `public.workspace_cookie_pool` (`WHERE id = $cookieId AND workspace_id = $wid`).
 */

import { CANONICAL_FINGERPRINT, pinterestFetch } from '../core/pinterest/client.mjs';
import { PINTEREST_ORIGINS } from '../lib/pinterest-hosts.mjs';
import { cancelResponseBody, readBoundedResponseJson } from '../lib/bounded-response.mjs';
import { redactSecrets } from '../http/security-and-response.mjs';
import { buildZoneAGuardTelemetry } from '../modules/workspaces/auth-session-guard.mjs';
import { persistPoolCookieProbeResult } from '../modules/workspaces/context.mjs';
import { normalizePinterestCookie } from '../utils.mjs';

const PINTEREST_COOKIE_PROBE_URL =
  `${PINTEREST_ORIGINS.WWW}/resource/UserHomefeedResource/get/?source_url=%2F&data=%7B%22options%22%3A%7B%22page_size%22%3A1%7D%2C%22context%22%3A%7B%7D%7D`;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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
 * Pure-return live probe against Pinterest `UserHomefeedResource`:
 * - Performs `0` database reads or mutations (`workspaces-cookie-routes.mjs` performs the single DB write).
 * - Forwards `options.signal` into `pinterestFetch` to cancel in-flight requests on client disconnect.
 * - Classifies `401` / `1x 412` / login redirects as definitive expiry (`valid: false, inconclusive: false`),
 *   and `429` / `403` / `5xx` / network errors / aborts as `inconclusive: true`.
 */
export async function defaultLivePinterestCookieProbe(rawCookie, options = {}) {
  const formatted = normalizePinterestCookie(rawCookie, { authFlag: 1 });
  if (!formatted || !formatted.includes('_auth=1')) {
    return { valid: false, inconclusive: false, status: 400, error: 'INVALID_COOKIE_FORMAT' };
  }
  const signal = options?.signal || null;
  if (signal?.aborted) {
    return buildAbortedProbeResult(signal.reason);
  }

  let res;
  try {
    res = await pinterestFetch(PINTEREST_COOKIE_PROBE_URL, {
      zone: 'AUTH_COOKIE',
      cookie: formatted,
      method: 'GET',
      redirect: 'manual',
      timeoutMs: 8000,
      skipCircuitBreaker: true,
      headers: buildCookieProbeHeaders(),
      ...(signal ? { signal } : {}),
      ...(typeof options?.fetchImpl === 'function' ? { fetchImpl: options.fetchImpl } : {})
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      await cancelResponseBody(res);
      if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
      const location = String(res.headers?.get?.('location') || '');
      if (/\/login\b|\/auth\b/i.test(location)) {
        return { valid: false, inconclusive: false, status: res.status, error: 'LOGIN_REDIRECT_SESSION_EXPIRED' };
      }
      return { valid: false, inconclusive: true, status: res.status, error: `HTTP_${res.status}_REDIRECT` };
    }
    if (res.status === 401 || res.status === 412) {
      await cancelResponseBody(res);
      if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
      const errCode = res.status === 401 ? 'HTTP_401_SESSION_EXPIRED' : 'HTTP_412_LOGIN_REQUIRED';
      return { valid: false, inconclusive: false, status: res.status, error: errCode };
    }
    if (!res.ok) {
      await cancelResponseBody(res);
      if (signal?.aborted) return buildAbortedProbeResult(signal.reason);
      return { valid: false, inconclusive: true, status: res.status, error: `HTTP_${res.status}` };
    }
    const json = await readBoundedResponseJson(res, 1024 * 1024).catch(() => null);
    if (signal?.aborted) {
      return buildAbortedProbeResult(signal.reason);
    }
    if (!json || typeof json !== 'object') {
      return { valid: false, inconclusive: true, status: res.status, error: 'INVALID_PROBE_JSON' };
    }
    const errHttp = Number(json?.resource_response?.error?.http_status || 0);
    if (errHttp === 401 || errHttp === 412) {
      return { valid: false, inconclusive: false, status: errHttp, error: 'SESSION_EXPIRED' };
    }
    if (errHttp === 429 || errHttp === 403 || errHttp >= 500) {
      return { valid: false, inconclusive: true, status: errHttp, error: `HTTP_${errHttp}` };
    }
    return { valid: true, inconclusive: false, status: res.status };
  } catch (err) {
    await cancelResponseBody(res);
    if (signal?.aborted || err?.name === 'AbortError') {
      return buildAbortedProbeResult(err || signal?.reason);
    }
    return { valid: false, inconclusive: true, status: 0, error: redactSecrets(err?.message || 'PROBE_NETWORK_ERROR') };
  }
}

export async function persistCookieProbeHealth(
  sql,
  workspaceId,
  cookieId,
  cookieHealth,
  cookieLastError,
  { preserveHealth = false } = {}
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
  const { cookie, summary } = await persistPoolCookieProbeResult(sql, workspaceId, cookieId, {
    cookieHealth,
    cookieLastError,
    preserveHealth
  });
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
