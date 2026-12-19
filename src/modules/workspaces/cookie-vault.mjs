/**
 * Workspace Zone-A Encrypted Pinterest Cookie Vault (`src/modules/workspaces/cookie-vault.mjs`)
 *
 * Layer-3 leaf implementing strict `enc:v1:` AES-256-GCM AAD-bound cookie storage,
 * honest 5-state `cookie_health` tracking, DB-error rethrow, and strict WS 2+ isolation.
 */

import { formatPinterestCookie } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import {
  assertNoHeaderInjection,
  buildWorkspaceCookieAad,
  encryptSecret,
  decryptSecret
} from '../../lib/secret-crypto.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  normalizePinGraphRules
} from './settings-helpers.mjs';
import {
  DEFAULT_MAX_DAILY_REQUESTS,
  buildZoneAGuardTelemetry
} from './auth-session-guard.mjs';

/**
 * Returns strictly redacted Zone-A cookie status for a workspace.
 * [INVARIANT: ZERO-SECRET-LEAK] NEVER returns raw cookie value or token prefixes.
 */
export async function getWorkspaceCookieStatus(sql, workspaceId = DEFAULT_WORKSPACE_ID) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql || typeof sql !== 'function') {
    return {
      workspace_id: wid,
      has_cookie: false,
      is_configured: false,
      guest_only_discovery: false,
      preview: '',
      cookie_health: 'missing',
      cookie_checked_at: null,
      cookie_last_error: null,
      zone_a_guard: buildZoneAGuardTelemetry(null, { dailyCap: DEFAULT_MAX_DAILY_REQUESTS })
    };
  }
  const [row] = await sql`
    SELECT
      (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
      COALESCE(guest_only_discovery, FALSE) AS guest_only_discovery,
      cookie_health,
      cookie_checked_at,
      cookie_last_error,
      auth_daily_requests,
      auth_daily_date,
      auth_cooldown_until,
      auth_lease_until,
      updated_at
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1;
  `;
  const hasCookie = Boolean(row?.has_cookie);
  return {
    workspace_id: wid,
    has_cookie: hasCookie,
    is_configured: hasCookie,
    guest_only_discovery: Boolean(row?.guest_only_discovery === true),
    preview: hasCookie ? '[CONFIGURED]' : '',
    cookie_health: row?.cookie_health || (hasCookie ? 'untested' : 'missing'),
    cookie_checked_at: row?.cookie_checked_at || null,
    cookie_last_error: row?.cookie_last_error || null,
    zone_a_guard: buildZoneAGuardTelemetry(row || null, { dailyCap: DEFAULT_MAX_DAILY_REQUESTS }),
    updated_at: row?.updated_at || null
  };
}

/**
 * Write-only Zone-A Pinterest Session Cookie persistence per workspace.
 * Strictly encrypts using AES-256-GCM (`enc:v1:...`) with `COOKIE_ENCRYPTION_KEY` and workspace AAD.
 * NEVER falls back to plaintext writes and NEVER returns raw cookie text.
 */
export async function saveWorkspaceCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, rawCookie = '', options = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof rawCookie !== 'string') {
    const err = new Error('A valid Pinterest session cookie string (> 10 characters) is required.');
    err.status = 400;
    throw err;
  }
  assertNoHeaderInjection(rawCookie);
  const cleanRaw = rawCookie.trim();
  if (cleanRaw.length <= 10) {
    const err = new Error('A valid Pinterest session cookie string (> 10 characters) is required.');
    err.status = 400;
    throw err;
  }
  if (!sql || typeof sql !== 'function') {
    throw new Error('Database client (sql) is required to save workspace cookie.');
  }

  const aad = buildWorkspaceCookieAad(wid);
  const storedValue = encryptSecret(cleanRaw, {
    aad,
    env: options?.env || null
  });

  const rows = await sql`
    INSERT INTO workspace_settings (
      workspace_id,
      pinterest_cookie_enc,
      cookie_health,
      cookie_checked_at,
      cookie_last_error,
      auth_cooldown_until,
      auth_lease_until,
      auth_lease_owner,
      pin_graph_rules,
      updated_at
    )
    VALUES (${wid}, ${storedValue}, 'untested', NULL, NULL, NULL, NULL, NULL, ${jsonbParam(sql, normalizePinGraphRules())}, NOW())
    ON CONFLICT (workspace_id) DO UPDATE SET
      pinterest_cookie_enc = EXCLUDED.pinterest_cookie_enc,
      cookie_health = 'untested',
      cookie_checked_at = NULL,
      cookie_last_error = NULL,
      auth_cooldown_until = NULL,
      auth_lease_until = NULL,
      auth_lease_owner = NULL,
      updated_at = NOW()
    RETURNING
      COALESCE(guest_only_discovery, FALSE) AS guest_only_discovery,
      auth_daily_requests,
      auth_daily_date,
      auth_cooldown_until,
      auth_lease_until;
  `;

  const row = rows?.[0] || null;
  return {
    workspace_id: wid,
    has_cookie: true,
    is_configured: true,
    guest_only_discovery: Boolean(row?.guest_only_discovery === true),
    preview: '[CONFIGURED]',
    cookie_health: 'untested',
    cookie_checked_at: null,
    cookie_last_error: null,
    zone_a_guard: buildZoneAGuardTelemetry(row, { dailyCap: DEFAULT_MAX_DAILY_REQUESTS })
  };
}

/**
 * Clears the Zone-A Pinterest Session Cookie for a workspace.
 */
export async function clearWorkspaceCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql || typeof sql !== 'function') {
    throw new Error('Database client (sql) is required to clear workspace cookie.');
  }

  const rows = await sql`
    UPDATE workspace_settings
    SET
      pinterest_cookie_enc = NULL,
      cookie_health = 'missing',
      cookie_checked_at = NULL,
      cookie_last_error = NULL,
      auth_cooldown_until = NULL,
      auth_lease_until = NULL,
      auth_lease_owner = NULL,
      updated_at = NOW()
    WHERE workspace_id = ${wid}
    RETURNING
      COALESCE(guest_only_discovery, FALSE) AS guest_only_discovery,
      auth_daily_requests,
      auth_daily_date,
      auth_cooldown_until,
      auth_lease_until;
  `;

  const row = rows?.[0] || null;
  return {
    workspace_id: wid,
    has_cookie: false,
    is_configured: false,
    guest_only_discovery: Boolean(row?.guest_only_discovery === true),
    preview: '',
    cookie_health: 'missing',
    cookie_checked_at: null,
    cookie_last_error: null,
    zone_a_guard: buildZoneAGuardTelemetry(row, { dailyCap: DEFAULT_MAX_DAILY_REQUESTS })
  };
}

const CRYPTO_DECRYPT_ERROR_CODES = new Set([
  'SECRET_DECRYPT_FAILED',
  'UNENCRYPTED_SECRET_REJECTED',
  'COOKIE_ENCRYPTION_KEY_MISSING',
  'INVALID_ENCRYPTION_KEY',
  'INVALID_SECRET_CHARS'
]);

/**
 * Pure in-memory decryptor for a pre-loaded `workspace_settings.pinterest_cookie_enc` value.
 * Catches ONLY the 5 canonical crypto error codes; rethrows all other errors.
 */
export function decryptWorkspaceCookieValue(rawEnc, workspaceId = DEFAULT_WORKSPACE_ID, { env = null } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const raw = typeof rawEnc === 'string' ? rawEnc.trim() : '';
  if (!wid || raw.length === 0) {
    return { rawCookie: '', source: 'none', decryptFailed: false };
  }
  try {
    const decrypted = decryptSecret(raw, {
      aad: buildWorkspaceCookieAad(wid),
      env: env || null
    });
    if (decrypted.length > 10) {
      return { rawCookie: decrypted, source: `workspace:${wid}:pinterest_cookie_enc`, decryptFailed: false };
    }
  } catch (err) {
    if (CRYPTO_DECRYPT_ERROR_CODES.has(err?.code)) {
      console.error(`[workspaces/context] Failed to decrypt cookie for workspace ${wid}: ${err.code}`);
      return { rawCookie: '', source: 'decrypt_error', decryptFailed: true, errorCode: err.code };
    }
    throw err;
  }
  return { rawCookie: '', source: 'none', decryptFailed: false };
}

/**
 * Formats a `decryptWorkspaceCookieValue` result into the canonical active cookie envelope.
 */
export function formatResolvedActiveCookie(wsResolved, workspaceId = DEFAULT_WORKSPACE_ID) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (wsResolved?.decryptFailed) {
    return {
      workspaceId: wid,
      rawCookie: '',
      formattedCookie: '',
      hasCookie: false,
      decryptFailed: true,
      misconfigured: true,
      errorCode: wsResolved.errorCode || 'SECRET_DECRYPT_FAILED',
      source: 'decrypt_error'
    };
  }
  if (wsResolved?.rawCookie && wsResolved.rawCookie.length > 10) {
    return {
      workspaceId: wid,
      rawCookie: wsResolved.rawCookie,
      formattedCookie: formatPinterestCookie(wsResolved.rawCookie),
      hasCookie: true,
      decryptFailed: false,
      source: wsResolved.source
    };
  }
  return {
    workspaceId: wid,
    rawCookie: '',
    formattedCookie: '',
    hasCookie: false,
    decryptFailed: false,
    source: 'none'
  };
}

/**
 * Internal resolver for a specific workspace's stored `enc:v1:` Pinterest session cookie.
 * Strictly rejects plaintext or tampered values (fail-closed) and NEVER logs raw secrets.
 * Rethrows all non-crypto PostgreSQL/transport errors.
 */
export async function resolveWorkspaceRawCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, options = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  if (!wid || !sql || typeof sql !== 'function') {
    return { rawCookie: '', source: 'none', decryptFailed: false };
  }
  const [row] = await sql`
    SELECT pinterest_cookie_enc
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1;
  `;
  return decryptWorkspaceCookieValue(row?.pinterest_cookie_enc, wid, { env: options?.env || null });
}

/**
 * Canonical Single Source of Truth (SSOT) Pinterest Session Cookie resolver across all crawlers, routes, and services.
 * 100% Symmetric Multi-Workspace Isolation (WS1 === WSN):
 * - Reads STRICTLY from `workspace_settings.pinterest_cookie_enc` (`enc:v1:` AES-256-GCM) for `workspaceId`.
 * - Fail-closed on decrypt/plaintext failure (`decryptFailed: true`, `misconfigured: true`).
 * - ZERO fallback to `process.env.PINTEREST_COOKIE` or `runtimeCookie` on ANY workspace (including WS1).
 * - When a workspace has no stored cookie, returns `hasCookie: false` (clean Guest Mode `_auth=0`).
 */
export async function resolveActivePinterestCookie(sql, { workspaceId = DEFAULT_WORKSPACE_ID, env = null } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const wsResolved = await resolveWorkspaceRawCookie(sql, wid, { env });
  return formatResolvedActiveCookie(wsResolved, wid);
}
