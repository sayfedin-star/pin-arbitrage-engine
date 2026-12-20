/**
 * src/routes/workspaces-cookie-probe.mjs
 *
 * Live Zone-A Pinterest session cookie probe & per-cookie health persistence helper (`< 160 LOC`).
 * Persists strictly against `public.workspace_cookie_pool` (`WHERE id = $cookieId AND workspace_id = $wid`).
 */

import { CANONICAL_FINGERPRINT, pinterestFetch } from '../core/pinterest/client.mjs';
import { redactSecrets } from '../http/security-and-response.mjs';
import { parseStrictPositiveInt } from '../lib/validators.mjs';
import { buildPoolCookieSource, resolvePoolCookieId } from '../modules/workspaces/auth-session-sql.mjs';
import {
  buildZoneAGuardTelemetry,
  runWorkspaceAuthSession,
  persistVaultCookieExpired,
  persistVaultCookieValid
} from '../modules/workspaces/auth-session-guard.mjs';
import { persistPoolCookieProbeResult } from '../modules/workspaces/context.mjs';
import { normalizePinterestCookie } from '../utils.mjs';

const PINTEREST_COOKIE_PROBE_URL =
  'https://www.pinterest.com/resource/UserHomefeedResource/get/?source_url=%2F&data=%7B%22options%22%3A%7B%22page_size%22%3A1%7D%2C%22context%22%3A%7B%7D%7D';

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
    'Referer': 'https://www.pinterest.com/'
  };
}

async function runCookieProbeHttp(formatted, { authHooks = null, sql = null, workspaceId = null, cookieId = null, cookieSource = null } = {}) {
  let res;
  const targetRef = cookieId || cookieSource;
  try {
    res = await pinterestFetch(PINTEREST_COOKIE_PROBE_URL, {
      zone: 'AUTH_COOKIE',
      cookie: formatted,
      method: 'GET',
      redirect: 'manual',
      timeoutMs: 8000,
      skipCircuitBreaker: true,
      headers: buildCookieProbeHeaders(),
      ...(authHooks ? { authHooks } : {})
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      const location = String(res.headers?.get?.('location') || '');
      if (/\/login\b|\/auth\b/i.test(location)) {
        if (authHooks?.onAuthExpired) {
          await authHooks.onAuthExpired({ status: res.status, reason: 'LOGIN_REDIRECT_SESSION_EXPIRED', url: PINTEREST_COOKIE_PROBE_URL });
        } else if (sql && workspaceId && targetRef) {
          await persistVaultCookieExpired(sql, workspaceId, targetRef, 'LOGIN_REDIRECT_SESSION_EXPIRED');
        }
        return { valid: false, inconclusive: false, status: res.status, error: 'LOGIN_REDIRECT_SESSION_EXPIRED' };
      }
      return { valid: false, inconclusive: true, status: res.status, error: `HTTP_${res.status}_REDIRECT` };
    }
    if (res.status === 401 || res.status === 412) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      const errCode = res.status === 401 ? 'HTTP_401_SESSION_EXPIRED' : 'HTTP_412_LOGIN_REQUIRED';
      if (res.status === 412 && sql && workspaceId && targetRef) {
        await persistVaultCookieExpired(sql, workspaceId, targetRef, errCode);
      }
      return { valid: false, inconclusive: false, status: res.status, error: errCode };
    }
    if (!res.ok) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return { valid: false, inconclusive: true, status: res.status, error: `HTTP_${res.status}` };
    }
    const json = await res.json().catch(() => null);
    if (!json || typeof json !== 'object') {
      return { valid: false, inconclusive: true, status: res.status, error: 'INVALID_PROBE_JSON' };
    }
    const errHttp = Number(json?.resource_response?.error?.http_status || 0);
    if (errHttp === 401 || errHttp === 412) {
      if (authHooks?.onAuthExpired) {
        await authHooks.onAuthExpired({ status: errHttp, reason: 'SESSION_EXPIRED', url: PINTEREST_COOKIE_PROBE_URL });
      } else if (sql && workspaceId && targetRef) {
        await persistVaultCookieExpired(sql, workspaceId, targetRef, 'SESSION_EXPIRED');
      }
      return { valid: false, inconclusive: false, status: errHttp, error: 'SESSION_EXPIRED' };
    }
    if (errHttp === 429 || errHttp === 403 || errHttp >= 500) {
      if ((errHttp === 429 || errHttp === 403) && authHooks?.onAuthCooldown) {
        await authHooks.onAuthCooldown({ status: errHttp, reason: `HTTP_${errHttp}`, url: PINTEREST_COOKIE_PROBE_URL });
      }
      return { valid: false, inconclusive: true, status: errHttp, error: `HTTP_${errHttp}` };
    }
    if (!authHooks && sql && workspaceId && targetRef) {
      await persistVaultCookieValid(sql, workspaceId, targetRef);
    }
    return { valid: true, inconclusive: false, status: res.status };
  } catch (err) {
    if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
    return { valid: false, inconclusive: true, status: 0, error: redactSecrets(err?.message || 'PROBE_NETWORK_ERROR') };
  }
}

export async function defaultLivePinterestCookieProbe(rawCookie, options = {}) {
  const formatted = normalizePinterestCookie(rawCookie, { authFlag: 1 });
  if (!formatted || !formatted.includes('_auth=1')) {
    return { valid: false, inconclusive: false, status: 400, error: 'INVALID_COOKIE_FORMAT' };
  }
  const sql = typeof options?.sql === 'function' ? options.sql : null;
  const wid = parseStrictPositiveInt(options?.workspaceId);
  const cid = resolvePoolCookieId(options?.cookieId, options?.cookieSource);
  const cookieSource = wid && cid ? buildPoolCookieSource(wid, cid) : (options?.cookieSource || null);

  if (sql && wid && cid && options?.useAuthGuard !== false) {
    const res = await runWorkspaceAuthSession(
      sql,
      wid,
      ({ authHooks }) => runCookieProbeHttp(formatted, { authHooks, sql, workspaceId: wid, cookieId: cid, cookieSource }),
      { cookieId: cid, cookieSource }
    );
    if (!res?.blocked) return res;
    if (res.reason === 'cookie_unhealthy' && res.cookieHealth === 'expired' && options?.allowRetryExpired !== false) {
      return await runCookieProbeHttp(formatted, { sql, workspaceId: wid, cookieId: cid, cookieSource });
    }
    if (res.reason === 'cooldown_active') {
      return { valid: false, inconclusive: true, status: 429, error: 'COOLDOWN_ACTIVE' };
    }
  }
  return await runCookieProbeHttp(formatted, { sql, workspaceId: wid, cookieId: cid, cookieSource });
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
      checkedAt: fallbackIso,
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
    checkedAt: cookie?.cookie_checked_at || summary?.cookie_checked_at || fallbackIso,
    guestOnlyDiscovery: Boolean(summary?.guest_only_discovery === true),
    cookieHealth: cookie?.cookie_health || summary?.cookie_health || (preserveHealth ? 'untested' : cookieHealth),
    zoneAGuard: summary?.zone_a_guard || buildZoneAGuardTelemetry([])
  };
}
