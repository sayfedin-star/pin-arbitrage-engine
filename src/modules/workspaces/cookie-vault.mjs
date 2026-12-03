/**
 * Workspace Zone-A Encrypted Pinterest Cookie Vault (`src/modules/workspaces/cookie-vault.mjs`)
 *
 * Layer-3 leaf implementing strict `enc:v1:` AES-256-GCM AAD-bound cookie storage,
 * honest 5-state `cookie_health` tracking, DB-error rethrow, and strict WS 2+ isolation.
 */

import { formatPinterestCookie } from '../../utils.mjs';
import {
  assertNoHeaderInjection,
  buildWorkspaceCookieAad,
  encryptSecret,
  decryptSecret
} from '../../lib/secret-crypto.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId
} from './settings-helpers.mjs';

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
      preview: '',
      cookie_health: 'missing',
      cookie_checked_at: null,
      cookie_last_error: null
    };
  }
  const [row] = await sql`
    SELECT
      (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
      cookie_health,
      cookie_checked_at,
      cookie_last_error,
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
    preview: hasCookie ? '[CONFIGURED]' : '',
    cookie_health: row?.cookie_health || (hasCookie ? 'untested' : 'missing'),
    cookie_checked_at: row?.cookie_checked_at || null,
    cookie_last_error: row?.cookie_last_error || null,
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

  await sql`
    INSERT INTO workspace_settings (
      workspace_id,
      pinterest_cookie_enc,
      cookie_health,
      cookie_checked_at,
      cookie_last_error,
      updated_at
    )
    VALUES (${wid}, ${storedValue}, 'untested', NULL, NULL, NOW())
    ON CONFLICT (workspace_id) DO UPDATE SET
      pinterest_cookie_enc = EXCLUDED.pinterest_cookie_enc,
      cookie_health = 'untested',
      cookie_checked_at = NULL,
      cookie_last_error = NULL,
      updated_at = NOW();
  `;

  return {
    workspace_id: wid,
    has_cookie: true,
    is_configured: true,
    preview: '[CONFIGURED]',
    cookie_health: 'untested',
    cookie_checked_at: null,
    cookie_last_error: null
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

  await sql`
    UPDATE workspace_settings
    SET
      pinterest_cookie_enc = NULL,
      cookie_health = 'missing',
      cookie_checked_at = NULL,
      cookie_last_error = NULL,
      updated_at = NOW()
    WHERE workspace_id = ${wid};
  `;

  return {
    workspace_id: wid,
    has_cookie: false,
    is_configured: false,
    preview: '',
    cookie_health: 'missing',
    cookie_checked_at: null,
    cookie_last_error: null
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
  try {
    const [row] = await sql`
      SELECT pinterest_cookie_enc
      FROM workspace_settings
      WHERE workspace_id = ${wid}
      LIMIT 1;
    `;
    const raw = typeof row?.pinterest_cookie_enc === 'string' ? row.pinterest_cookie_enc.trim() : '';
    if (raw.length > 0) {
      const decrypted = decryptSecret(raw, {
        aad: buildWorkspaceCookieAad(wid),
        env: options?.env || null
      });
      if (decrypted.length > 10) {
        return { rawCookie: decrypted, source: `workspace:${wid}:pinterest_cookie_enc`, decryptFailed: false };
      }
    }
  } catch (err) {
    if (
      err?.code === 'SECRET_DECRYPT_FAILED' ||
      err?.code === 'UNENCRYPTED_SECRET_REJECTED' ||
      err?.code === 'COOKIE_ENCRYPTION_KEY_MISSING' ||
      err?.code === 'INVALID_ENCRYPTION_KEY' ||
      err?.code === 'INVALID_SECRET_CHARS'
    ) {
      console.error(`[workspaces/context] Failed to decrypt cookie for workspace ${wid}: ${err.code}`);
      return { rawCookie: '', source: 'decrypt_error', decryptFailed: true, errorCode: err.code };
    }
    throw err;
  }
  return { rawCookie: '', source: 'none', decryptFailed: false };
}

/**
 * Canonical Single Source of Truth (SSOT) Pinterest Session Cookie resolver across all crawlers, routes, and services.
 * Resolution priority:
 * 1. `workspace_settings.pinterest_cookie_enc` (`enc:v1:` AES-256-GCM) for the requested `workspaceId`.
 *    Fail-closed on decrypt/plaintext failure: never falls back to runtime or env cookies.
 * 2. Strict Workspace Isolation: WS 2+ NEVER inherits WS 1 or global env cookies.
 * 3. Default Workspace (1) fallback ONLY if DB vault is empty: explicit `runtimeCookie` -> `env.PINTEREST_COOKIE`.
 */
export async function resolveActivePinterestCookie(sql, { workspaceId = DEFAULT_WORKSPACE_ID, env = null, runtimeCookie = '' } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  const wsResolved = await resolveWorkspaceRawCookie(sql, wid, { env });
  if (wsResolved.decryptFailed) {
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
  if (wsResolved.rawCookie && wsResolved.rawCookie.length > 10) {
    return {
      workspaceId: wid,
      rawCookie: wsResolved.rawCookie,
      formattedCookie: formatPinterestCookie(wsResolved.rawCookie),
      hasCookie: true,
      decryptFailed: false,
      source: wsResolved.source
    };
  }

  if (wid !== DEFAULT_WORKSPACE_ID) {
    return {
      workspaceId: wid,
      rawCookie: '',
      formattedCookie: '',
      hasCookie: false,
      source: 'none'
    };
  }

  const cleanRuntime = typeof runtimeCookie === 'string' ? runtimeCookie.trim() : '';
  if (cleanRuntime.length > 10) {
    return {
      workspaceId: wid,
      rawCookie: cleanRuntime,
      formattedCookie: formatPinterestCookie(cleanRuntime),
      hasCookie: true,
      source: 'runtime'
    };
  }

  const envCandidates = [
    { val: env?.PINTEREST_COOKIE, src: 'env:PINTEREST_COOKIE' },
    { val: typeof process !== 'undefined' ? process.env?.PINTEREST_COOKIE : '', src: 'process_env:PINTEREST_COOKIE' }
  ];
  for (const cand of envCandidates) {
    const clean = typeof cand.val === 'string' ? cand.val.trim() : '';
    if (clean.length > 10) {
      return {
        workspaceId: wid,
        rawCookie: clean,
        formattedCookie: formatPinterestCookie(clean),
        hasCookie: true,
        source: cand.src
      };
    }
  }

  return {
    workspaceId: wid,
    rawCookie: '',
    formattedCookie: '',
    hasCookie: false,
    source: 'none'
  };
}
