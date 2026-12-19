/**
 * src/routes/workspaces-cookie-probe.mjs
 *
 * Extracted live Zone-A Pinterest session cookie probe & health persistence helper (`< 100 LOC`).
 * Keeps `src/routes/workspaces.mjs` cleanly below `< 420 LOC`.
 */

import { CANONICAL_FINGERPRINT, pinterestFetch } from '../core/pinterest/client.mjs';
import { jsonbParam } from '../db/client.mjs';
import { redactSecrets } from '../http/security-and-response.mjs';
import { parseStrictPositiveInt } from '../lib/validators.mjs';
import {
  DEFAULT_MAX_DAILY_REQUESTS,
  buildZoneAGuardTelemetry,
  withWorkspaceAuthSessionLease,
  persistVaultCookieExpired,
  persistVaultCookieValid
} from '../modules/workspaces/auth-session-guard.mjs';
import { normalizePinGraphRules } from '../modules/workspaces/context.mjs';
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

async function runCookieProbeHttp(formatted, { authHooks = null, sql = null, workspaceId = null, cookieSource = null } = {}) {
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
      ...(authHooks ? { authHooks } : {})
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      const location = String(res.headers?.get?.('location') || '');
      if (/\/login\b|\/auth\b/i.test(location)) {
        if (authHooks?.onAuthExpired) {
          await authHooks.onAuthExpired({ status: res.status, reason: 'LOGIN_REDIRECT_SESSION_EXPIRED', url: PINTEREST_COOKIE_PROBE_URL });
        } else if (sql && workspaceId) {
          await persistVaultCookieExpired(sql, workspaceId, cookieSource, 'LOGIN_REDIRECT_SESSION_EXPIRED');
        }
        return { valid: false, inconclusive: false, status: res.status, error: 'LOGIN_REDIRECT_SESSION_EXPIRED' };
      }
      return { valid: false, inconclusive: true, status: res.status, error: `HTTP_${res.status}_REDIRECT` };
    }
    if (res.status === 401 || res.status === 412) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      const errCode = res.status === 401 ? 'HTTP_401_SESSION_EXPIRED' : 'HTTP_412_LOGIN_REQUIRED';
      if (res.status === 412 && sql && workspaceId) {
        await persistVaultCookieExpired(sql, workspaceId, cookieSource, errCode);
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
      } else if (sql && workspaceId) {
        await persistVaultCookieExpired(sql, workspaceId, cookieSource, 'SESSION_EXPIRED');
      }
      return { valid: false, inconclusive: false, status: errHttp, error: 'SESSION_EXPIRED' };
    }
    if (errHttp === 429 || errHttp === 403 || errHttp >= 500) {
      if ((errHttp === 429 || errHttp === 403) && authHooks?.onAuthCooldown) {
        await authHooks.onAuthCooldown({ status: errHttp, reason: `HTTP_${errHttp}`, url: PINTEREST_COOKIE_PROBE_URL });
      }
      return { valid: false, inconclusive: true, status: errHttp, error: `HTTP_${errHttp}` };
    }
    if (!authHooks && sql && workspaceId) {
      await persistVaultCookieValid(sql, workspaceId, cookieSource);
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
  const cookieSource = wid ? (options?.cookieSource || `workspace:${wid}:pinterest_cookie_enc`) : null;

  if (sql && wid && options?.useAuthLease !== false) {
    const leaseRes = await withWorkspaceAuthSessionLease(
      sql,
      wid,
      ({ authHooks }) => runCookieProbeHttp(formatted, { authHooks, sql, workspaceId: wid, cookieSource }),
      { mode: 'interactive', cookieSource, maxWaitMs: 4000 }
    );
    if (leaseRes?.acquired) {
      return leaseRes;
    }
    if (leaseRes?.reason === 'cookie_unhealthy' && leaseRes?.cookieHealth === 'expired' && options?.allowRetryExpired !== false) {
      return await runCookieProbeHttp(formatted, { sql, workspaceId: wid, cookieSource });
    }
    if (leaseRes?.reason === 'cooldown_active' || leaseRes?.reason === 'lease_busy' || leaseRes?.reason === 'daily_budget_exhausted') {
      return {
        valid: false,
        inconclusive: true,
        status: 429,
        error: String(leaseRes.reason).toUpperCase()
      };
    }
  }
  return await runCookieProbeHttp(formatted, { sql, workspaceId: wid, cookieSource });
}

export async function persistCookieProbeHealth(
  sql,
  workspaceId,
  cookieHealth,
  cookieLastError,
  { preserveHealth = false } = {}
) {
  const fallbackIso = new Date().toISOString();
  const safeErr = cookieLastError == null ? null : String(cookieLastError).slice(0, 128);
  if (!sql || typeof sql !== 'function') {
    return {
      checkedAt: fallbackIso,
      guestOnlyDiscovery: false,
      cookieHealth: preserveHealth ? 'untested' : cookieHealth,
      zoneAGuard: buildZoneAGuardTelemetry(null, { dailyCap: DEFAULT_MAX_DAILY_REQUESTS })
    };
  }
  const updated = preserveHealth
    ? await sql`
        UPDATE workspace_settings
        SET
          cookie_health = COALESCE(NULLIF(cookie_health, ''), 'untested'),
          cookie_checked_at = NOW(),
          cookie_last_error = ${safeErr},
          updated_at = NOW()
        WHERE workspace_id = ${workspaceId}
        RETURNING cookie_health, cookie_checked_at, COALESCE(guest_only_discovery, FALSE) AS guest_only_discovery,
          auth_daily_requests, auth_daily_date, auth_cooldown_until, auth_lease_until;
      `
    : await sql`
        UPDATE workspace_settings
        SET
          cookie_health = ${cookieHealth},
          cookie_checked_at = NOW(),
          cookie_last_error = ${safeErr},
          updated_at = NOW()
        WHERE workspace_id = ${workspaceId}
        RETURNING cookie_health, cookie_checked_at, COALESCE(guest_only_discovery, FALSE) AS guest_only_discovery,
          auth_daily_requests, auth_daily_date, auth_cooldown_until, auth_lease_until;
      `;
  let row = Array.isArray(updated) && updated[0] ? updated[0] : null;
  if (!row) {
    const defaultPgRules = normalizePinGraphRules();
    const inserted = preserveHealth
      ? await sql`
          INSERT INTO workspace_settings (
            workspace_id, cookie_health, cookie_checked_at, cookie_last_error, pin_graph_rules, updated_at
          )
          VALUES (${workspaceId}, 'untested', NOW(), ${safeErr}, ${jsonbParam(sql, defaultPgRules)}, NOW())
          ON CONFLICT (workspace_id) DO UPDATE SET
            cookie_health = COALESCE(NULLIF(workspace_settings.cookie_health, ''), 'untested'),
            cookie_checked_at = EXCLUDED.cookie_checked_at,
            cookie_last_error = EXCLUDED.cookie_last_error,
            updated_at = NOW()
          RETURNING cookie_health, cookie_checked_at, COALESCE(guest_only_discovery, FALSE) AS guest_only_discovery,
            auth_daily_requests, auth_daily_date, auth_cooldown_until, auth_lease_until;
        `
      : await sql`
          INSERT INTO workspace_settings (
            workspace_id, cookie_health, cookie_checked_at, cookie_last_error, pin_graph_rules, updated_at
          )
          VALUES (${workspaceId}, ${cookieHealth}, NOW(), ${safeErr}, ${jsonbParam(sql, defaultPgRules)}, NOW())
          ON CONFLICT (workspace_id) DO UPDATE SET
            cookie_health = EXCLUDED.cookie_health,
            cookie_checked_at = EXCLUDED.cookie_checked_at,
            cookie_last_error = EXCLUDED.cookie_last_error,
            updated_at = NOW()
          RETURNING cookie_health, cookie_checked_at, COALESCE(guest_only_discovery, FALSE) AS guest_only_discovery,
            auth_daily_requests, auth_daily_date, auth_cooldown_until, auth_lease_until;
        `;
    row = Array.isArray(inserted) && inserted[0] ? inserted[0] : null;
  }
  const checkedAt = row?.cookie_checked_at;
  const iso = checkedAt instanceof Date ? checkedAt.toISOString() : (checkedAt ? String(checkedAt) : fallbackIso);
  return {
    checkedAt: iso,
    guestOnlyDiscovery: Boolean(row?.guest_only_discovery === true),
    cookieHealth: row?.cookie_health || (preserveHealth ? 'untested' : cookieHealth),
    zoneAGuard: buildZoneAGuardTelemetry(row || null, { dailyCap: DEFAULT_MAX_DAILY_REQUESTS })
  };
}
