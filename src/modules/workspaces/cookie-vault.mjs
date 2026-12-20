/**
 * Workspace Zone-A Encrypted Pinterest Cookie Vault (`src/modules/workspaces/cookie-vault.mjs`)
 *
 * Layer-3 canonical facade delegating 100% to `src/modules/workspaces/cookie-pool.mjs`
 * (`public.workspace_cookie_pool`, workspace-scoped AES-256-GCM AAD, strict WS1 === WSN).
 */

import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';
import {
  getWorkspaceCookiePoolSummary,
  addWorkspaceCookie,
  clearWorkspaceCookiePool,
  resolvePrimaryPoolCookie
} from './cookie-pool.mjs';

export async function getWorkspaceCookieStatus(sql, workspaceId = DEFAULT_WORKSPACE_ID) {
  return getWorkspaceCookiePoolSummary(sql, workspaceId);
}

export async function saveWorkspaceCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, rawCookie = '', options = {}) {
  return addWorkspaceCookie(sql, workspaceId, rawCookie, options);
}

export async function clearWorkspaceCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID) {
  return clearWorkspaceCookiePool(sql, workspaceId);
}

export async function resolveWorkspaceRawCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, options = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const resolved = await resolvePrimaryPoolCookie(sql, wid, {
    env: options?.env || null,
    shardIndex: options?.shardIndex ?? 0
  });
  return {
    cookieId: resolved.cookieId,
    rawCookie: resolved.rawCookie,
    source: resolved.source,
    decryptFailed: resolved.decryptFailed,
    ...(resolved.errorCode ? { errorCode: resolved.errorCode } : {})
  };
}

export async function resolveActivePinterestCookie(
  sql,
  { workspaceId = DEFAULT_WORKSPACE_ID, env = null, shardIndex = 0 } = {}
) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  return resolvePrimaryPoolCookie(sql, wid, { env, shardIndex });
}
