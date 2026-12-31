/**
 * src/modules/workspaces/cookie-pool.mjs
 *
 * Layer-3 Single-SSOT Multi-Cookie Pool & Vault Service (`public.workspace_cookie_pool`):
 * - Workspace-scoped AES-256-GCM encryption (`AAD = workspace:${wid}:pinterest_cookie`)
 * - HKDF-HMAC `cookie_fingerprint` dedup & lazy upgrade inside `runInTx` (`409 DUPLICATE_COOKIE`)
 * - Live decrypt verification on all summary/write/probe/GET paths (`WS1 === WSN`, 0 env fallbacks)
 */

import { formatPinterestCookie } from '../../utils.mjs';
import { runInTx } from '../../db/client.mjs';
import {
  AIMD_RPS_POLICY, AUTO_ADAPTIVE_SHARDS_PER_COOKIE,
  resolveEffectiveZoneAShardCap, resolvePhase1ACookieMaxRps, resolvePhase1AIdleResetRps
} from '../../lib/cookie-runtime-policy.mjs';
import {
  assertNoHeaderInjection, buildWorkspaceCookieAad, resolveEncryptionKeys,
  encryptSecret, decryptSecret, computeWorkspaceCookieHmac, computeWorkspaceCookieFingerprintCandidates
} from '../../lib/secret-crypto.mjs';
import {
  AUTH_MAX_SHARDS_PER_COOKIE_BOUNDS, DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE,
  DEFAULT_WORKSPACE_ID, normalizeAuthMaxShardsPerCookie, parsePositiveWorkspaceId
} from './settings-helpers.mjs';
import { buildPoolCookieSource, resetIdleAimdCookiePoolTargets, toAuthIsoOrNull, toAuthTsMs } from './auth-session-sql.mjs';
import {
  normalizeCookiePlaintextForFingerprint, orderPoolForShard, sanitizeCookieLabel, formatPoolCookieRow,
  buildCookiePoolSummaryProjection, selectWorkspaceCookiePoolRowsSql, selectWorkspaceCookieRowByIdSql,
  selectWorkspaceCookiesForUpdateSql, backfillCookieFingerprintSql, insertWorkspaceCookieSql,
  updateWorkspaceCookieMetaSql, deleteWorkspaceCookieSql, deleteAllWorkspaceCookiesSql,
  updateWorkspaceCookieProbeHealthSql, fetchWorkspaceCookiePolicySql
} from './cookie-pool-sql.mjs';

export { orderPoolForShard };
export const MAX_WORKSPACE_COOKIES = 25;
const MAX_COOKIE_BYTES = 16_384;
const CRYPTO_DECRYPT_ERROR_CODES = new Set([
  'SECRET_DECRYPT_FAILED', 'UNENCRYPTED_SECRET_REJECTED',
  'COOKIE_ENCRYPTION_KEY_MISSING', 'INVALID_ENCRYPTION_KEY', 'INVALID_SECRET_CHARS'
]);

const makeStatusErr = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, ...(code ? { code } : {}) });
const createDuplicateCookieError = () => makeStatusErr(409, 'This Pinterest session cookie is already saved in this workspace pool.', 'DUPLICATE_COOKIE');
const createKeyMissingError = () => makeStatusErr(503, 'COOKIE_ENCRYPTION_KEY is not configured; refusing to store workspace cookie.', 'COOKIE_ENCRYPTION_KEY_MISSING');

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
      if (!silent) console.error(`[workspaces/cookie-pool] Failed to decrypt cookie id=${cookieId} for ws=${wid}: ${err.code}`);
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
  const rawRps = Number(row.aimd_target_rps);
  const rawGen = Number(row.aimd_generation);
  const rawStrikes = Number(row.backoff_strike_count);
  return {
    id: cid, cookieId: cid, workspaceId: wid,
    label: sanitizeCookieLabel(row.label),
    isEnabled: row.is_enabled !== false,
    cookieHealth: dec.decryptFailed ? 'decrypt_failed' : (['untested', 'valid', 'expired', 'decrypt_failed'].includes(rawHealth) ? rawHealth : 'untested'),
    cookieCheckedAt: toAuthIsoOrNull(row.cookie_checked_at),
    authCooldownUntilMs: toAuthTsMs(row.auth_cooldown_until),
    aimdTargetRps: Number.isFinite(rawRps) && rawRps >= AIMD_RPS_POLICY.minRps && rawRps <= 10.0 ? Number(rawRps.toFixed(4)) : AIMD_RPS_POLICY.defaultRps,
    aimdGeneration: Number.isInteger(rawGen) && rawGen >= 1 ? rawGen : 1,
    backoffStrikeCount: Number.isInteger(rawStrikes) && rawStrikes >= 0 ? rawStrikes : 0,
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
    cookieHealth: 'missing', cookieCheckedAt: null, authCooldownUntilMs: 0,
    aimdTargetRps: AIMD_RPS_POLICY.defaultRps, aimdGeneration: 1, backoffStrikeCount: 0,
    rawCookie: '', formattedCookie: '', hasCookie: false, decryptFailed: false,
    misconfigured: false, errorCode: null, source: 'none'
  };
}

const IDLE_AIMD_RESET_MS = 6 * 3600 * 1000;
const isRecoverableRow = (r) => {
  if (!r || r.is_enabled === false) return false;
  const h = String(r.cookie_health || 'untested').trim().toLowerCase();
  return h === 'valid' || h === 'untested';
};
const countRecoverableCookies = (rows) => (Array.isArray(rows) ? rows : []).reduce((n, r) => n + (isRecoverableRow(r) ? 1 : 0), 0);
const resolveAimdFallbackRps = (k, rawRps) => (k <= 1 && Number(rawRps) > resolvePhase1ACookieMaxRps(1) ? resolvePhase1ACookieMaxRps(1) : resolvePhase1AIdleResetRps(k));
function hasIdleAimdResetCandidate(rows, nowMs = Date.now()) {
  const list = Array.isArray(rows) ? rows : [];
  const k = countRecoverableCookies(list);
  if (k <= 0) return false;
  const [idleTarget, maxRps] = [resolvePhase1AIdleResetRps(k), resolvePhase1ACookieMaxRps(k)];
  for (const r of list) {
    if (!isRecoverableRow(r)) continue;
    const rawRps = Number(r.aimd_target_rps);
    if (!Number.isFinite(rawRps)) continue;
    const rps = Number(rawRps.toFixed(4));
    if (k <= 1 && rps > maxRps) return true;
    const cdMs = toAuthTsMs(r.auth_cooldown_until);
    if (Number(r.backoff_strike_count || 0) !== 0 || rps >= idleTarget || cdMs > nowMs) continue;
    const lastActMs = Math.max(toAuthTsMs(r.updated_at), toAuthTsMs(r.cookie_checked_at), cdMs, toAuthTsMs(r.created_at));
    if (lastActMs > 0 && lastActMs <= nowMs - IDLE_AIMD_RESET_MS) return true;
  }
  return false;
}
/** Loads and decrypts all enabled pool cookies for `workspaceId` once at shard startup (`ORDER BY id ASC`). */
export async function loadWorkspaceCookiePool(sql, workspaceId = DEFAULT_WORKSPACE_ID, { env = null, enabledOnly = true } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof sql !== 'function') return { workspaceId: wid, cookies: [], decryptFailedCookies: [], decryptFailedCount: 0, firstDecryptError: null, authMaxConcurrentShardsPerCookie: DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE };
  const [rawRows, policy] = await Promise.all([
    selectWorkspaceCookiePoolRowsSql(sql, wid, { includeEnc: true, enabledOnly }),
    fetchWorkspaceCookiePolicySql(sql, wid)
  ]);
  let rows = rawRows;
  if (hasIdleAimdResetCandidate(rows)) {
    const k = countRecoverableCookies(rows);
    const resetOut = await resetIdleAimdCookiePoolTargets(sql, wid);
    if (resetOut?.ok) {
      if (resetOut.resetCount > 0 && Array.isArray(resetOut.resetRows)) {
        const byId = new Map(resetOut.resetRows.map((r) => [Number(r.id), r]));
        rows = rows.map((r) => {
          const u = byId.get(Number(r?.id));
          return u ? { ...r, aimd_target_rps: u.aimd_target_rps ?? resolveAimdFallbackRps(k, r.aimd_target_rps), aimd_generation: u.aimd_generation ?? (Number(r.aimd_generation || 1) + 1) } : r;
        });
      } else rows = await selectWorkspaceCookiePoolRowsSql(sql, wid, { includeEnc: true, enabledOnly });
    }
  }
  const cookies = [], decryptFailedCookies = [];
  let decryptFailedCount = 0, firstDecryptError = null;
  for (const row of rows) {
    const dec = decryptPoolCookieRow(row, wid, { env });
    if (!dec) continue;
    if (dec.decryptFailed) { decryptFailedCount += 1; decryptFailedCookies.push(dec); if (!firstDecryptError) firstDecryptError = dec.errorCode || 'SECRET_DECRYPT_FAILED'; }
    else if (dec.hasCookie) cookies.push(dec);
  }
  return { workspaceId: wid, cookies, decryptFailedCookies, decryptFailedCount, firstDecryptError, authMaxConcurrentShardsPerCookie: normalizeAuthMaxShardsPerCookie(policy.auth_max_concurrent_shards_per_cookie, DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE) };
}

/**
 * Verifies AES-256-GCM decryption across `workspace_cookie_pool` rows without leaking `cookie_enc`,
 * marking only `CRYPTO_DECRYPT_ERROR_CODES` failures as `cookie_health: 'decrypt_failed'`.
 */
export function verifyWorkspaceCookiePoolRows(rows, workspaceId = DEFAULT_WORKSPACE_ID, { env = null, silent = false } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const { cookie_enc: enc, ...safeRow } = row || {};
    const dec = decryptPoolCiphertext(enc, wid, Number(safeRow.id), { env, silent });
    return dec.decryptFailed
      ? { ...safeRow, cookie_health: 'decrypt_failed', cookie_last_error: dec.errorCode || safeRow.cookie_last_error || 'SECRET_DECRYPT_FAILED' }
      : safeRow;
  });
}

async function fetchVerifiedPoolSummaryAndRows(sql, wid, { env = process.env, nowMs = Date.now(), queueDepth = 0, includeCookieEnc = true } = {}) {
  const shouldVerifyEnc = includeCookieEnc !== false;
  const [rows, policy] = await Promise.all([
    selectWorkspaceCookiePoolRowsSql(sql, wid, { includeEnc: shouldVerifyEnc, enabledOnly: false }),
    fetchWorkspaceCookiePolicySql(sql, wid)
  ]);
  const verifiedRows = shouldVerifyEnc ? verifyWorkspaceCookiePoolRows(rows, wid, { env }) : rows;
  const summary = buildCookiePoolSummaryProjection(verifiedRows, {
    workspaceId: wid,
    guestOnlyDiscovery: policy.guest_only_discovery,
    authMaxConcurrentShardsPerCookie: policy.auth_max_concurrent_shards_per_cookie,
    queueDepth,
    nowMs
  });
  return { verifiedRows, summary };
}

export async function getWorkspaceCookiePoolSummary(sql, workspaceId = DEFAULT_WORKSPACE_ID, { env = process.env, nowMs = Date.now(), queueDepth = 0, includeCookieEnc = true } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof sql !== 'function') return buildCookiePoolSummaryProjection([], { workspaceId: wid, queueDepth, nowMs });
  const { summary } = await fetchVerifiedPoolSummaryAndRows(sql, wid, { env, nowMs, queueDepth, includeCookieEnc });
  return summary;
}

/**
 * Canonical cookie-aware shard cap delegating to `resolveEffectiveZoneAShardCap`:
 * - Pure Guest (`guestOnly === true`) or `K = 0` preserves `plannedShards` (up to repoCap 20).
 * - Authenticated Zone-A (`K >= 1`) applies manual `[1..20]` or Auto Adaptive (`null`).
 */
export function applyCookieAwareShardCap({
  plannedShards = 1, healthyPoolCount = null, authMaxConcurrentShardsPerCookie = undefined,
  guestOnly = false, queueDepth = 0, minTargetRps = null,
  workspaceSettings = null, cookiePoolSummary = null, settingsOverrides = null
} = {}) {
  const base = Math.max(0, Math.floor(Number(plannedShards) || 0));
  if (base <= 0) return 0;
  const ovGuest = settingsOverrides?.discovery?.guest_only_discovery ?? settingsOverrides?.guest_only_discovery;
  const effectiveGuestOnly = typeof ovGuest === 'boolean'
    ? ovGuest
    : Boolean(guestOnly === true || cookiePoolSummary?.guest_only_discovery === true || workspaceSettings?.guest_only_discovery === true);
  const rawK = healthyPoolCount ?? cookiePoolSummary?.healthy_count ?? workspaceSettings?.healthy_count ?? 0;
  const healthyCount = Number.isFinite(Number(rawK)) ? Math.max(0, Math.floor(Number(rawK))) : 0;
  const rawManual = authMaxConcurrentShardsPerCookie !== undefined
    ? authMaxConcurrentShardsPerCookie
    : (settingsOverrides?.auth_max_concurrent_shards_per_cookie !== undefined
        ? settingsOverrides.auth_max_concurrent_shards_per_cookie
        : (cookiePoolSummary?.auth_max_concurrent_shards_per_cookie !== undefined
            ? cookiePoolSummary.auth_max_concurrent_shards_per_cookie
            : (workspaceSettings?.auth_max_concurrent_shards_per_cookie !== undefined
                ? workspaceSettings.auth_max_concurrent_shards_per_cookie
                : AUTO_ADAPTIVE_SHARDS_PER_COOKIE)));
  return resolveEffectiveZoneAShardCap({
    plannedShards: base, guestOnly: effectiveGuestOnly, healthyCookieCount: healthyCount,
    manualShardsPerCookie: rawManual, queueDepth,
    minTargetRps: minTargetRps ?? cookiePoolSummary?.min_target_rps ?? AIMD_RPS_POLICY.defaultRps,
    repoCap: AUTH_MAX_SHARDS_PER_COOKIE_BOUNDS[1]
  });
}

export async function listWorkspaceCookies(sql, workspaceId = DEFAULT_WORKSPACE_ID, { env = process.env, nowMs = Date.now(), queueDepth = 0 } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof sql !== 'function') return { ...buildCookiePoolSummaryProjection([], { workspaceId: wid, queueDepth, nowMs }), cookies: [] };
  const { verifiedRows, summary } = await fetchVerifiedPoolSummaryAndRows(sql, wid, { env, nowMs, queueDepth });
  return { ...summary, cookies: verifiedRows.map((r) => formatPoolCookieRow(r, { nowMs })).filter(Boolean) };
}

/**
 * Write-only encrypted insert into `workspace_cookie_pool` inside `runInTx`.
 * Enforces `409 DUPLICATE_COOKIE` across HKDF-HMAC (`primary`/`prev`), legacy SHA-256, and
 * canonical decrypted plaintext, lazily upgrading existing non-colliding fingerprints first.
 */
export async function addWorkspaceCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, rawCookie = '', options = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof rawCookie !== 'string') throw makeStatusErr(400, 'A valid Pinterest session cookie string (> 10 characters) is required.', 'BAD_REQUEST');
  if (Buffer.byteLength(rawCookie, 'utf8') > MAX_COOKIE_BYTES) {
    throw makeStatusErr(400, `Pinterest session cookie exceeds maximum size of ${MAX_COOKIE_BYTES} bytes.`, 'COOKIE_TOO_LARGE');
  }
  assertNoHeaderInjection(rawCookie);
  const cleanRaw = rawCookie.trim();
  if (cleanRaw.length <= 10) throw makeStatusErr(400, 'A valid Pinterest session cookie string (> 10 characters) is required.', 'BAD_REQUEST');
  if (typeof sql !== 'function') throw new Error('Database client (sql) is required to save workspace cookie.');

  const env = options?.env || null;
  const { primaryKey } = resolveEncryptionKeys(env);
  if (!primaryKey) throw createKeyMissingError();
  const cookieEnc = encryptSecret(cleanRaw, { aad: buildWorkspaceCookieAad(wid), env });
  const incomingCanonical = normalizeCookiePlaintextForFingerprint(cleanRaw);
  const { primaryFingerprint: candidateFp, allCandidates } = computeWorkspaceCookieFingerprintCandidates(incomingCanonical, wid, { env, requirePrimary: true });
  const primaryFingerprint = computeWorkspaceCookieHmac(incomingCanonical, wid, primaryKey) || candidateFp;
  const incomingCandidateSet = new Set(allCandidates);
  if (primaryFingerprint) incomingCandidateSet.add(primaryFingerprint);
  const requestedLabel = sanitizeCookieLabel(options?.label);
  const isEnabled = options?.isEnabled !== false && options?.is_enabled !== false;

  let insertedRow = null;
  try {
    const txOut = await runInTx(sql, async (tx) => {
      const existing = await selectWorkspaceCookiesForUpdateSql(tx, wid);
      if (existing.length >= MAX_WORKSPACE_COOKIES) {
        throw makeStatusErr(400, `Workspace cookie pool cannot exceed ${MAX_WORKSPACE_COOKIES} cookies.`, 'COOKIE_POOL_LIMIT_EXCEEDED');
      }
      const claimed = new Set();
      const pendingUpgrades = [];
      let duplicateDetected = false;
      for (const row of existing) {
        const rowId = Number(row?.id);
        const existingFp = row?.cookie_fingerprint ? String(row.cookie_fingerprint).trim() : '';
        if (existingFp) {
          if (incomingCandidateSet.has(existingFp)) duplicateDetected = true;
          claimed.add(existingFp);
        }
        if (!row?.cookie_enc) continue;
        const dec = decryptPoolCiphertext(row.cookie_enc, wid, rowId, { env });
        if (dec.decryptFailed || !dec.rawCookie) continue;
        const rowCanonical = normalizeCookiePlaintextForFingerprint(dec.rawCookie);
        if (rowCanonical && incomingCanonical && rowCanonical === incomingCanonical) duplicateDetected = true;
        const expPrimaryFp = rowCanonical ? computeWorkspaceCookieHmac(rowCanonical, wid, primaryKey) : null;
        if (expPrimaryFp && incomingCandidateSet.has(expPrimaryFp)) duplicateDetected = true;
        if (expPrimaryFp && existingFp !== expPrimaryFp) pendingUpgrades.push({ rowId, expPrimaryFp });
      }
      for (const { rowId, expPrimaryFp } of pendingUpgrades) {
        if (!claimed.has(expPrimaryFp)) {
          await backfillCookieFingerprintSql(tx, wid, rowId, expPrimaryFp);
          claimed.add(expPrimaryFp);
        }
      }
      if (duplicateDetected || (primaryFingerprint && claimed.has(primaryFingerprint))) {
        return { duplicate: true, insertedRow: null };
      }
      const finalLabel = requestedLabel || (existing.length === 0 ? 'Primary' : `Cookie #${existing.length + 1}`);
      const row = await insertWorkspaceCookieSql(tx, { wid, label: finalLabel, cookieEnc, fingerprint: primaryFingerprint, isEnabled });
      return { duplicate: false, insertedRow: row };
    });
    if (txOut?.duplicate) throw createDuplicateCookieError();
    insertedRow = txOut?.insertedRow || null;
  } catch (err) {
    if (err?.code === '23505') throw createDuplicateCookieError();
    throw err;
  }

  const summary = await getWorkspaceCookiePoolSummary(sql, wid, { env: env || process.env });
  return { ...summary, cookie: formatPoolCookieRow(insertedRow) };
}

export async function updateWorkspaceCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, cookieId, patch = {}, { env = process.env } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cid = parsePositiveWorkspaceId(cookieId);
  if (typeof sql !== 'function') throw new Error('Database client (sql) is required.');
  if (!cid) throw makeStatusErr(400, 'Valid numeric cookie ID is required.');
  const hasLabel = patch && Object.prototype.hasOwnProperty.call(patch, 'label');
  const hasEnabled = patch && Object.prototype.hasOwnProperty.call(patch, 'is_enabled');
  if (hasLabel && patch.label !== null && typeof patch.label !== 'string') throw makeStatusErr(400, 'label must be a string.');
  if (hasEnabled && typeof patch.is_enabled !== 'boolean') throw makeStatusErr(400, 'is_enabled must be a boolean.');
  const updated = await updateWorkspaceCookieMetaSql(sql, wid, cid, {
    ...(hasLabel ? { label: patch.label ?? '' } : {}),
    ...(hasEnabled ? { isEnabled: patch.is_enabled } : {})
  });
  if (!updated) return null;
  const summary = await getWorkspaceCookiePoolSummary(sql, wid, { env });
  return { ...summary, cookie: formatPoolCookieRow(updated) };
}

export async function deleteWorkspaceCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, cookieId, { env = process.env } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cid = parsePositiveWorkspaceId(cookieId);
  if (typeof sql !== 'function') throw new Error('Database client (sql) is required.');
  if (!cid) throw makeStatusErr(400, 'Valid numeric cookie ID is required.');
  const deletedId = await deleteWorkspaceCookieSql(sql, wid, cid);
  if (!deletedId) return null;
  const summary = await getWorkspaceCookiePoolSummary(sql, wid, { env });
  return { ...summary, deleted_id: deletedId };
}

async function clearWorkspaceCookiePool(sql, workspaceId = DEFAULT_WORKSPACE_ID, { env = process.env } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof sql !== 'function') throw new Error('Database client (sql) is required to clear workspace cookie.');
  const deletedCount = await deleteAllWorkspaceCookiesSql(sql, wid);
  const summary = await getWorkspaceCookiePoolSummary(sql, wid, { env });
  return { ...summary, deleted_count: deletedCount };
}

export async function resolvePoolCookieById(sql, workspaceId = DEFAULT_WORKSPACE_ID, cookieId, { env = null } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cid = parsePositiveWorkspaceId(cookieId);
  if (typeof sql !== 'function' || !cid) return null;
  const row = await selectWorkspaceCookieRowByIdSql(sql, wid, cid, { includeEnc: true });
  return row ? decryptPoolCookieRow(row, wid, { env }) : null;
}

async function resolvePrimaryPoolCookie(sql, workspaceId = DEFAULT_WORKSPACE_ID, { env = null, shardIndex = 0, nowMs = Date.now() } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (typeof sql !== 'function') return resolvePrimaryCookieFromPoolRows([], wid, { env, shardIndex, nowMs });
  const rows = await selectWorkspaceCookiePoolRowsSql(sql, wid, { includeEnc: true, enabledOnly: true });
  return resolvePrimaryCookieFromPoolRows(rows, wid, { env, shardIndex, nowMs });
}

export async function persistPoolCookieProbeResult(
  sql, workspaceId = DEFAULT_WORKSPACE_ID, cookieId,
  { cookieHealth, cookieLastError = null, preserveHealth = false, env = process.env } = {}
) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cid = parsePositiveWorkspaceId(cookieId);
  const updated = (typeof sql === 'function' && cid)
    ? await updateWorkspaceCookieProbeHealthSql(sql, wid, cid, { cookieHealth, cookieLastError, preserveHealth })
    : null;
  const summary = await getWorkspaceCookiePoolSummary(sql, wid, { env });
  return { cookie: updated ? formatPoolCookieRow(updated) : null, summary };
}

export const getWorkspaceCookieStatus = (sql, wid = DEFAULT_WORKSPACE_ID, opts = {}) => getWorkspaceCookiePoolSummary(sql, wid, opts);
export const saveWorkspaceCookie = (sql, wid = DEFAULT_WORKSPACE_ID, rawCookie = '', opts = {}) => addWorkspaceCookie(sql, wid, rawCookie, opts);
export const clearWorkspaceCookie = (sql, wid = DEFAULT_WORKSPACE_ID, opts = {}) => clearWorkspaceCookiePool(sql, wid, opts);
export const resolveActivePinterestCookie = (sql, { workspaceId = DEFAULT_WORKSPACE_ID, env = null, shardIndex = 0 } = {}) => resolvePrimaryPoolCookie(sql, parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID, { env, shardIndex });
