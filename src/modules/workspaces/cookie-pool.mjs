/**
 * src/modules/workspaces/cookie-pool.mjs
 *
 * Layer-3 Single-SSOT Multi-Cookie Pool Service (`public.workspace_cookie_pool`):
 * - Workspace-scoped AES-256-GCM encryption (`AAD = workspace:${wid}:pinterest_cookie`)
 * - Lazy `cookie_fingerprint` SHA-256 backfill inside `runInTx` + HTTP 409 dedup enforcement
 * - Strict `WS1 === WSN` multi-workspace symmetry (`0` env.PINTEREST_COOKIE fallbacks)
 */

import { formatPinterestCookie } from '../../utils.mjs';
import { runInTx } from '../../db/client.mjs';
import {
  assertNoHeaderInjection,
  buildWorkspaceCookieAad,
  encryptSecret,
  decryptSecret
} from '../../lib/secret-crypto.mjs';
import { AUTH_MAX_SHARDS_PER_COOKIE_BOUNDS, DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE, DEFAULT_WORKSPACE_ID, normalizeAuthMaxShardsPerCookie, parsePositiveWorkspaceId } from './settings-helpers.mjs';
import { buildPoolCookieSource, toAuthIsoOrNull, toAuthTsMs } from './auth-session-sql.mjs';
import {
  computeCookieFingerprint,
  orderPoolForShard,
  sanitizeCookieLabel,
  formatPoolCookieRow,
  buildCookiePoolSummaryProjection,
  selectWorkspaceCookiePoolRowsSql,
  selectWorkspaceCookieRowByIdSql,
  selectWorkspaceCookiesForUpdateSql,
  backfillCookieFingerprintSql,
  insertWorkspaceCookieSql,
  updateWorkspaceCookieMetaSql,
  deleteWorkspaceCookieSql,
  deleteAllWorkspaceCookiesSql,
  updateWorkspaceCookieProbeHealthSql,
  fetchWorkspaceCookiePolicySql
} from './cookie-pool-sql.mjs';

export { orderPoolForShard };
export const MAX_WORKSPACE_COOKIES = 25;
const MAX_COOKIE_BYTES = 16_384;

const CRYPTO_DECRYPT_ERROR_CODES = new Set([
  'SECRET_DECRYPT_FAILED', 'UNENCRYPTED_SECRET_REJECTED',
  'COOKIE_ENCRYPTION_KEY_MISSING', 'INVALID_ENCRYPTION_KEY', 'INVALID_SECRET_CHARS'
]);

const createCookieValidationError = (message, code) => Object.assign(new Error(message), { status: 400, statusCode: 400, code });

function createDuplicateCookieError() {
  return Object.assign(
    new Error('This Pinterest session cookie is already saved in this workspace pool.'),
    { status: 409, statusCode: 409, code: 'DUPLICATE_COOKIE' }
  );
}

function decryptPoolCiphertext(rawEnc, wid, cookieId, { env = null, silent = false } = {}) {
  const raw = typeof rawEnc === 'string' ? rawEnc.trim() : '';
  if (!wid || raw.length === 0) return { rawCookie: '', source: 'none', decryptFailed: false, errorCode: null };
  try {
    const decrypted = decryptSecret(raw, { aad: buildWorkspaceCookieAad(wid), env: env || null });
    if (decrypted.length > 10) {
      return { rawCookie: decrypted, source: buildPoolCookieSource(wid, cookieId), decryptFailed: false, errorCode: null };
    }
  } catch (err) {
    if (CRYPTO_DECRYPT_ERROR_CODES.has(err?.code)) {
      if (!silent) {
        console.error(`[workspaces/cookie-pool] Failed to decrypt cookie id=${cookieId} for ws=${wid}: ${err.code}`);
      }
      return { rawCookie: '', source: 'decrypt_error', decryptFailed: true, errorCode: err.code };
    }
    throw err;
  }
  return { rawCookie: '', source: 'none', decryptFailed: false, errorCode: null };
}

function decryptPoolCookieRow(row, workspaceId = DEFAULT_WORKSPACE_ID, { env = null, silent = false } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!row || typeof row !== 'object') return null;
  const cid = Number(row.id);
  const dec = decryptPoolCiphertext(row.cookie_enc, wid, cid, { env, silent });
  const rawHealth = String(row.cookie_health || 'untested').trim().toLowerCase();
  return {
    id: cid,
    cookieId: cid,
    workspaceId: wid,
    label: sanitizeCookieLabel(row.label),
    isEnabled: row.is_enabled !== false,
    cookieHealth: dec.decryptFailed ? 'decrypt_failed' : (['untested', 'valid', 'expired', 'decrypt_failed'].includes(rawHealth) ? rawHealth : 'untested'),
    cookieCheckedAt: toAuthIsoOrNull(row.cookie_checked_at),
    authCooldownUntilMs: toAuthTsMs(row.auth_cooldown_until),
    rawCookie: dec.rawCookie,
    formattedCookie: dec.rawCookie ? formatPinterestCookie(dec.rawCookie) : '',
    hasCookie: Boolean(dec.rawCookie && dec.rawCookie.length > 10),
    decryptFailed: dec.decryptFailed,
    misconfigured: dec.decryptFailed,
    errorCode: dec.errorCode,
    source: dec.source
  };
}

/**
 * Resolves the active primary cookie from pre-loaded `workspace_cookie_pool` rows.
 */
export function resolvePrimaryCookieFromPoolRows(rows, workspaceId = DEFAULT_WORKSPACE_ID, { env = null, shardIndex = 0, nowMs = Date.now(), silent = false } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const enabledRows = (Array.isArray(rows) ? rows : []).filter((r) => r && r.is_enabled !== false);
  const ordered = orderPoolForShard(enabledRows, shardIndex);
  let coolingFallback = null;
  let expiredFallback = null;
  let firstDecryptFail = null;

  for (const row of ordered) {
    const slot = decryptPoolCookieRow(row, wid, { env, silent });
    if (!slot) continue;
    if (slot.decryptFailed) { if (!firstDecryptFail) firstDecryptFail = slot; continue; }
    if (!slot.hasCookie) continue;
    if (slot.cookieHealth === 'expired') { if (!expiredFallback) expiredFallback = slot; continue; }
    if (slot.authCooldownUntilMs > nowMs) {
      if (!coolingFallback || slot.authCooldownUntilMs < coolingFallback.authCooldownUntilMs) coolingFallback = slot;
      continue;
    }
    return slot;
  }

  if (coolingFallback) return coolingFallback;
  if (expiredFallback) return expiredFallback;
  if (firstDecryptFail) return firstDecryptFail;
  return {
    id: null, cookieId: null, workspaceId: wid, label: '', isEnabled: false,
    cookieHealth: 'missing', cookieCheckedAt: null, authCooldownUntilMs: 0, rawCookie: '', formattedCookie: '',
    hasCookie: false, decryptFailed: false, misconfigured: false, errorCode: null, source: 'none'
  };
}

/**
 * Loads and decrypts all enabled pool cookies for `workspaceId` once at shard startup (`ORDER BY id ASC`).
 */
export async function loadWorkspaceCookiePool(sql, workspaceId = DEFAULT_WORKSPACE_ID, { env = null, enabledOnly = true } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof sql !== 'function') {
    return {
      workspaceId: wid, cookies: [], decryptFailedCookies: [],
      decryptFailedCount: 0, firstDecryptError: null, authMaxConcurrentShardsPerCookie: DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE
    };
  }
  const [rows, policy] = await Promise.all([
    selectWorkspaceCookiePoolRowsSql(sql, wid, { includeEnc: true, enabledOnly }),
    fetchWorkspaceCookiePolicySql(sql, wid)
  ]);
  const cookies = [];
  const decryptFailedCookies = [];
  let decryptFailedCount = 0;
  let firstDecryptError = null;
  for (const row of rows) {
    const dec = decryptPoolCookieRow(row, wid, { env });
    if (!dec) continue;
    if (dec.decryptFailed) {
      decryptFailedCount += 1;
      decryptFailedCookies.push(dec);
      if (!firstDecryptError) firstDecryptError = dec.errorCode || 'SECRET_DECRYPT_FAILED';
    } else if (dec.hasCookie) {
      cookies.push(dec);
    }
  }
  return {
    workspaceId: wid, cookies, decryptFailedCookies, decryptFailedCount, firstDecryptError,
    authMaxConcurrentShardsPerCookie: normalizeAuthMaxShardsPerCookie(policy.auth_max_concurrent_shards_per_cookie, DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE)
  };
}

export async function getWorkspaceCookiePoolSummary(sql, workspaceId = DEFAULT_WORKSPACE_ID, { nowMs = Date.now() } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof sql !== 'function') return buildCookiePoolSummaryProjection([], { workspaceId: wid, nowMs });
  const [rows, policy] = await Promise.all([
    selectWorkspaceCookiePoolRowsSql(sql, wid, { includeEnc: false, enabledOnly: false }),
    fetchWorkspaceCookiePolicySql(sql, wid)
  ]);
  return buildCookiePoolSummaryProjection(rows, {
    workspaceId: wid,
    guestOnlyDiscovery: policy.guest_only_discovery,
    authMaxConcurrentShardsPerCookie: policy.auth_max_concurrent_shards_per_cookie,
    nowMs
  });
}

/**
 * Canonical cookie-aware shard cap (`Design Y`: `min(plannedShards, K * M)`, `M in [1..6]`):
 * - Pure Guest (`guestOnly === true`) or `K = 0` (no healthy cookies): preserves `plannedShards` untouched.
 * - Authenticated Zone-A (`K >= 1`): normalizes `M` into `[1..6]` (default `4`, never unlimited)
 *   and caps to `Math.max(1, Math.min(plannedShards, K * M))`.
 */
export function applyCookieAwareShardCap({
  plannedShards = 1,
  healthyPoolCount = null,
  authMaxConcurrentShardsPerCookie = null,
  guestOnly = false,
  workspaceSettings = null,
  cookiePoolSummary = null,
  settingsOverrides = null
} = {}) {
  const base = Math.max(0, Math.floor(Number(plannedShards) || 0));
  if (base <= 0) return 0;
  const ovGuest = settingsOverrides?.discovery?.guest_only_discovery ?? settingsOverrides?.guest_only_discovery;
  const effectiveGuestOnly = typeof ovGuest === 'boolean'
    ? ovGuest
    : Boolean(
      guestOnly === true
      || cookiePoolSummary?.guest_only_discovery === true
      || workspaceSettings?.guest_only_discovery === true
    );
  if (effectiveGuestOnly) return base;
  const rawK = healthyPoolCount
    ?? cookiePoolSummary?.healthy_count
    ?? workspaceSettings?.healthy_count
    ?? 0;
  const healthyCount = Number.isFinite(Number(rawK)) ? Math.max(0, Math.floor(Number(rawK))) : 0;
  if (healthyCount <= 0) return base;
  const rawM = authMaxConcurrentShardsPerCookie
    ?? settingsOverrides?.auth_max_concurrent_shards_per_cookie
    ?? cookiePoolSummary?.auth_max_concurrent_shards_per_cookie
    ?? workspaceSettings?.auth_max_concurrent_shards_per_cookie
    ?? DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE;
  const maxPerCookie = normalizeAuthMaxShardsPerCookie(rawM, DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE);
  const [minPerCookieCap] = AUTH_MAX_SHARDS_PER_COOKIE_BOUNDS;
  return Math.max(minPerCookieCap, Math.min(base, healthyCount * maxPerCookie));
}

/**
 * Verifies AES-256-GCM decryption across `workspace_cookie_pool` rows without leaking `cookie_enc`,
 * marking only `CRYPTO_DECRYPT_ERROR_CODES` failures as `cookie_health: 'decrypt_failed'`
 * (rethrows non-crypto/DB errors). Shared SSOT for both `listWorkspaceCookies` and settings bundles.
 */
export function verifyWorkspaceCookiePoolRows(
  rows,
  workspaceId = DEFAULT_WORKSPACE_ID,
  { env = null, silent = false } = {}
) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const { cookie_enc: enc, ...safeRow } = row || {};
    const dec = decryptPoolCiphertext(enc, wid, Number(safeRow.id), { env, silent });
    if (dec.decryptFailed) {
      return {
        ...safeRow,
        cookie_health: 'decrypt_failed',
        cookie_last_error: dec.errorCode || safeRow.cookie_last_error || 'SECRET_DECRYPT_FAILED'
      };
    }
    return safeRow;
  });
}

export async function listWorkspaceCookies(
  sql,
  workspaceId = DEFAULT_WORKSPACE_ID,
  { env = null, nowMs = Date.now() } = {}
) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof sql !== 'function') return { ...buildCookiePoolSummaryProjection([], { workspaceId: wid, nowMs }), cookies: [] };
  const [rows, policy] = await Promise.all([
    selectWorkspaceCookiePoolRowsSql(sql, wid, { includeEnc: true, enabledOnly: false }),
    fetchWorkspaceCookiePolicySql(sql, wid)
  ]);
  const verifiedRows = verifyWorkspaceCookiePoolRows(rows, wid, { env });
  const summary = buildCookiePoolSummaryProjection(verifiedRows, {
    workspaceId: wid,
    guestOnlyDiscovery: policy.guest_only_discovery,
    authMaxConcurrentShardsPerCookie: policy.auth_max_concurrent_shards_per_cookie,
    nowMs
  });
  return { ...summary, cookies: verifiedRows.map((r) => formatPoolCookieRow(r, { nowMs })).filter(Boolean) };
}

/**
 * Write-only encrypted insert into `workspace_cookie_pool` inside `runInTx`.
 * Lazily backfills `cookie_fingerprint` on any `NULL`-fingerprint rows for this workspace
 * before enforcing HTTP 409 `DUPLICATE_COOKIE` uniqueness.
 */
export async function addWorkspaceCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, rawCookie = '', options = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof rawCookie !== 'string') {
    throw createCookieValidationError('A valid Pinterest session cookie string (> 10 characters) is required.', 'BAD_REQUEST');
  }
  if (Buffer.byteLength(rawCookie, 'utf8') > MAX_COOKIE_BYTES) {
    throw createCookieValidationError(`Pinterest session cookie exceeds maximum size of ${MAX_COOKIE_BYTES} bytes.`, 'COOKIE_TOO_LARGE');
  }
  assertNoHeaderInjection(rawCookie);
  const cleanRaw = rawCookie.trim();
  if (cleanRaw.length <= 10) {
    throw createCookieValidationError('A valid Pinterest session cookie string (> 10 characters) is required.', 'BAD_REQUEST');
  }
  if (typeof sql !== 'function') throw new Error('Database client (sql) is required to save workspace cookie.');

  const env = options?.env || null;
  const cookieEnc = encryptSecret(cleanRaw, { aad: buildWorkspaceCookieAad(wid), env });
  const fingerprint = computeCookieFingerprint(cleanRaw);
  const requestedLabel = sanitizeCookieLabel(options?.label);
  const isEnabled = options?.isEnabled !== false && options?.is_enabled !== false;

  let insertedRow = null;
  try {
    insertedRow = await runInTx(sql, async (tx) => {
      const existing = await selectWorkspaceCookiesForUpdateSql(tx, wid);
      if (existing.length >= MAX_WORKSPACE_COOKIES) {
        throw createCookieValidationError(`Workspace cookie pool cannot exceed ${MAX_WORKSPACE_COOKIES} cookies.`, 'COOKIE_POOL_LIMIT_EXCEEDED');
      }
      const claimed = new Set();
      for (const row of existing) {
        const existingFp = row?.cookie_fingerprint ? String(row.cookie_fingerprint).trim() : '';
        if (existingFp) claimed.add(existingFp);
      }
      for (const row of existing) {
        const existingFp = row?.cookie_fingerprint ? String(row.cookie_fingerprint).trim() : '';
        if (existingFp || !row?.cookie_enc) continue;
        const dec = decryptPoolCiphertext(row.cookie_enc, wid, Number(row.id), { env });
        if (dec.decryptFailed || !dec.rawCookie) continue;
        const backfilledFp = computeCookieFingerprint(dec.rawCookie);
        if (backfilledFp && !claimed.has(backfilledFp)) {
          await backfillCookieFingerprintSql(tx, wid, Number(row.id), backfilledFp);
          claimed.add(backfilledFp);
        }
      }
      if (fingerprint && claimed.has(fingerprint)) throw createDuplicateCookieError();
      const finalLabel = requestedLabel || (existing.length === 0 ? 'Primary' : `Cookie #${existing.length + 1}`);
      return insertWorkspaceCookieSql(tx, { wid, label: finalLabel, cookieEnc, fingerprint, isEnabled });
    });
  } catch (err) {
    if (err?.code === '23505') throw createDuplicateCookieError();
    throw err;
  }

  const summary = await getWorkspaceCookiePoolSummary(sql, wid);
  return { ...summary, cookie: formatPoolCookieRow(insertedRow) };
}

export async function updateWorkspaceCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, cookieId, patch = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cid = parsePositiveWorkspaceId(cookieId);
  if (typeof sql !== 'function') throw new Error('Database client (sql) is required.');
  if (!cid) throw Object.assign(new Error('Valid numeric cookie ID is required.'), { status: 400, statusCode: 400 });

  const hasLabel = patch && Object.prototype.hasOwnProperty.call(patch, 'label');
  const hasEnabled = patch && Object.prototype.hasOwnProperty.call(patch, 'is_enabled');
  if (hasLabel && patch.label !== null && typeof patch.label !== 'string') {
    throw Object.assign(new Error('label must be a string.'), { status: 400, statusCode: 400 });
  }
  if (hasEnabled && typeof patch.is_enabled !== 'boolean') {
    throw Object.assign(new Error('is_enabled must be a boolean.'), { status: 400, statusCode: 400 });
  }

  const updated = await updateWorkspaceCookieMetaSql(sql, wid, cid, {
    ...(hasLabel ? { label: patch.label ?? '' } : {}),
    ...(hasEnabled ? { isEnabled: patch.is_enabled } : {})
  });
  if (!updated) return null;
  const summary = await getWorkspaceCookiePoolSummary(sql, wid);
  return { ...summary, cookie: formatPoolCookieRow(updated) };
}

export async function deleteWorkspaceCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, cookieId) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cid = parsePositiveWorkspaceId(cookieId);
  if (typeof sql !== 'function') throw new Error('Database client (sql) is required.');
  if (!cid) throw Object.assign(new Error('Valid numeric cookie ID is required.'), { status: 400, statusCode: 400 });
  const deletedId = await deleteWorkspaceCookieSql(sql, wid, cid);
  if (!deletedId) return null;
  const summary = await getWorkspaceCookiePoolSummary(sql, wid);
  return { ...summary, deleted_id: deletedId };
}

export async function clearWorkspaceCookiePool(sql, workspaceId = DEFAULT_WORKSPACE_ID) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof sql !== 'function') throw new Error('Database client (sql) is required to clear workspace cookie.');
  const deletedCount = await deleteAllWorkspaceCookiesSql(sql, wid);
  const summary = await getWorkspaceCookiePoolSummary(sql, wid);
  return { ...summary, deleted_count: deletedCount };
}

export async function resolvePoolCookieById(sql, workspaceId = DEFAULT_WORKSPACE_ID, cookieId, { env = null } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cid = parsePositiveWorkspaceId(cookieId);
  if (typeof sql !== 'function' || !cid) return null;
  const row = await selectWorkspaceCookieRowByIdSql(sql, wid, cid, { includeEnc: true });
  return row ? decryptPoolCookieRow(row, wid, { env }) : null;
}

export async function resolvePrimaryPoolCookie(
  sql,
  workspaceId = DEFAULT_WORKSPACE_ID,
  { env = null, shardIndex = 0, nowMs = Date.now() } = {}
) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof sql !== 'function') return resolvePrimaryCookieFromPoolRows([], wid, { env, shardIndex, nowMs });
  const rows = await selectWorkspaceCookiePoolRowsSql(sql, wid, { includeEnc: true, enabledOnly: true });
  return resolvePrimaryCookieFromPoolRows(rows, wid, { env, shardIndex, nowMs });
}

export async function persistPoolCookieProbeResult(
  sql,
  workspaceId = DEFAULT_WORKSPACE_ID,
  cookieId,
  { cookieHealth, cookieLastError = null, preserveHealth = false } = {}
) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cid = parsePositiveWorkspaceId(cookieId);
  const updated = (typeof sql === 'function' && cid)
    ? await updateWorkspaceCookieProbeHealthSql(sql, wid, cid, { cookieHealth, cookieLastError, preserveHealth })
    : null;
  const summary = await getWorkspaceCookiePoolSummary(sql, wid);
  return { cookie: updated ? formatPoolCookieRow(updated) : null, summary };
}
