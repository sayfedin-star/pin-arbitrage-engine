/**
 * src/routes/workspaces-cookie-probe.mjs
 *
 * Extracted live Zone-A Pinterest session cookie probe & health persistence helper (`< 100 LOC`).
 * Keeps `src/routes/workspaces.mjs` cleanly below `< 420 LOC`.
 */

import { CANONICAL_FINGERPRINT } from '../core/pinterest/client.mjs';
import { redactSecrets } from '../http/security-and-response.mjs';
import { normalizePinterestCookie } from '../utils.mjs';

const PINTEREST_COOKIE_PROBE_URL =
  'https://www.pinterest.com/resource/UserHomefeedResource/get/?source_url=%2F&data=%7B%22options%22%3A%7B%22page_size%22%3A1%7D%2C%22context%22%3A%7B%7D%7D';

export async function defaultLivePinterestCookieProbe(rawCookie) {
  const formatted = normalizePinterestCookie(rawCookie, { authFlag: 1 });
  if (!formatted || !formatted.includes('_auth=1')) {
    return { valid: false, status: 400, error: 'INVALID_COOKIE_FORMAT' };
  }
  let res;
  try {
    res = await fetch(PINTEREST_COOKIE_PROBE_URL, {
      method: 'GET',
      headers: {
        'User-Agent': CANONICAL_FINGERPRINT.USER_AGENT,
        'X-App-Version': CANONICAL_FINGERPRINT.APP_VERSION,
        'Accept': 'application/json, text/javascript, */*, q=0.01',
        'Accept-Language': 'en-US,en;q=0.9',
        'X-Requested-With': 'XMLHttpRequest',
        'X-Pinterest-AppState': 'active',
        'X-Pinterest-PWS-Handler': 'www/index.js',
        'X-Pinterest-Source-Url': '/',
        'Referer': 'https://www.pinterest.com/',
        'Cookie': formatted
      },
      signal: AbortSignal.timeout(8000)
    });
    if (res.status === 401 || res.status === 412) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return { valid: false, status: res.status, error: res.status === 401 ? 'HTTP_401_SESSION_EXPIRED' : 'HTTP_412_LOGIN_REQUIRED' };
    }
    if (!res.ok) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return { valid: false, status: res.status, error: `HTTP_${res.status}` };
    }
    const json = await res.json().catch(() => null);
    const errHttp = Number(json?.resource_response?.error?.http_status || 0);
    if (errHttp === 401 || errHttp === 412) {
      return { valid: false, status: errHttp, error: 'SESSION_EXPIRED' };
    }
    return { valid: true, status: res.status };
  } catch (err) {
    if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
    return { valid: false, status: 0, error: redactSecrets(err?.message || 'PROBE_NETWORK_ERROR') };
  }
}

export async function persistCookieProbeHealth(sql, workspaceId, cookieHealth, cookieLastError) {
  const fallbackIso = new Date().toISOString();
  const safeErr = cookieLastError == null ? null : String(cookieLastError).slice(0, 128);
  if (!sql || typeof sql !== 'function') return { checkedAt: fallbackIso, guestOnlyDiscovery: false };
  const updated = await sql`
    UPDATE workspace_settings
    SET
      cookie_health = ${cookieHealth},
      cookie_checked_at = NOW(),
      cookie_last_error = ${safeErr},
      updated_at = NOW()
    WHERE workspace_id = ${workspaceId}
    RETURNING cookie_checked_at, COALESCE(guest_only_discovery, FALSE) AS guest_only_discovery;
  `;
  let row = Array.isArray(updated) && updated[0] ? updated[0] : null;
  if (!row) {
    const inserted = await sql`
      INSERT INTO workspace_settings (
        workspace_id, cookie_health, cookie_checked_at, cookie_last_error, updated_at
      )
      VALUES (${workspaceId}, ${cookieHealth}, NOW(), ${safeErr}, NOW())
      ON CONFLICT (workspace_id) DO UPDATE SET
        cookie_health = EXCLUDED.cookie_health,
        cookie_checked_at = EXCLUDED.cookie_checked_at,
        cookie_last_error = EXCLUDED.cookie_last_error,
        updated_at = NOW()
      RETURNING cookie_checked_at, COALESCE(guest_only_discovery, FALSE) AS guest_only_discovery;
    `;
    row = Array.isArray(inserted) && inserted[0] ? inserted[0] : null;
  }
  const checkedAt = row?.cookie_checked_at;
  const iso = checkedAt instanceof Date ? checkedAt.toISOString() : (checkedAt ? String(checkedAt) : fallbackIso);
  return { checkedAt: iso, guestOnlyDiscovery: Boolean(row?.guest_only_discovery === true) };
}
