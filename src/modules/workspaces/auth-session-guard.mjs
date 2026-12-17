/**
 * src/modules/workspaces/auth-session-guard.mjs
 *
 * Layer-3 Shared PG16 Zone-A Auth Session Coordinator (`workspace_settings` HOT columns):
 * - Micro-window lease serialization via `withWorkspaceAuthSessionLease`
 * - Cooldown propagation (`429`/`403`) & vault cookie health hooks (`createWorkspacePinterestAuthHooks`)
 * - UTC daily request telemetry & read-only guard state (`< 230 LOC`).
 */

import crypto from 'node:crypto';
import { sleepAbortable } from '../../utils.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import {
  DEFAULT_MAX_DAILY_REQUESTS,
  UNHEALTHY_COOKIE_STATES,
  isVaultSource,
  clampAuthInt,
  isMissingAuthGuardColumnError,
  isPgProgrammingError,
  toAuthTsMs,
  toAuthIsoOrNull,
  toAuthDateStrOrNull,
  formatGuardStateRow,
  fetchAuthGuardRowSql,
  fetchSharedGuardHealthSql,
  persistVaultCookieExpiredSql,
  persistVaultCookieValidSql,
  recordAuthRequestSql,
  recordCooldownAndReleaseSql,
  tryAcquireLeaseOnceSql,
  releaseLeaseOwnedSql
} from './auth-session-sql.mjs';

export { DEFAULT_MAX_DAILY_REQUESTS };

const ENCRYPTED_COOKIE_PREFIX_RE = /^enc:v\d+:/i;
const CONTROL_CHAR_RE = /[\r\n\0]/;

function makeLeaseOwner(ownerId) {
  const raw = String(ownerId || '').trim();
  if (raw) return raw.slice(0, 96);
  const runId = String(process.env.GITHUB_RUN_ID || 'local').trim();
  const worker = String(process.env.WORKER_INDEX ?? process.env.SHARD_NUMBER ?? '0').trim();
  return `pae-auth-${runId}-w${worker}-p${process.pid}-${crypto.randomBytes(4).toString('hex')}`.slice(0, 96);
}

/**
 * Validates that a resolved or raw Pinterest session cookie is genuinely decrypted,
 * non-empty, free of header-injection control characters, and contains a non-empty token.
 */
export function validateNonEmptyDecryptedCookie(cookieInput) {
  const fail = (reason) => ({ ok: false, reason, rawCookie: '' });
  if (cookieInput && typeof cookieInput === 'object') {
    if (cookieInput.decryptFailed === true) return fail('decrypt_failed');
    return validateNonEmptyDecryptedCookie(cookieInput.rawCookie ?? cookieInput.formattedCookie ?? '');
  }
  if (typeof cookieInput !== 'string') return fail('empty_cookie');
  const trimmed = cookieInput.trim();
  if (!trimmed) return fail('empty_cookie');
  if (CONTROL_CHAR_RE.test(trimmed)) return fail('invalid_cookie_chars');
  if (ENCRYPTED_COOKIE_PREFIX_RE.test(trimmed)) return fail('encrypted_cookie_not_decrypted');
  if (trimmed.includes('=')) {
    const parts = trimmed.split(';').map((p) => p.trim()).filter(Boolean);
    let hasSessKey = false;
    let hasValidSessValue = false;
    let hasAnySubstantialToken = false;
    for (const part of parts) {
      const eqIdx = part.indexOf('=');
      if (eqIdx === -1) continue;
      const key = part.slice(0, eqIdx).trim().toLowerCase();
      const val = part.slice(eqIdx + 1).trim();
      if (key === '_pinterest_sess') {
        hasSessKey = true;
        if (val.length > 10) hasValidSessValue = true;
      }
      if (val.length > 10) hasAnySubstantialToken = true;
    }
    if ((hasSessKey && !hasValidSessValue) || !hasAnySubstantialToken) return fail('empty_session_token');
  } else if (trimmed.length <= 10) {
    return fail('cookie_too_short');
  }
  return { ok: true, reason: 'valid', rawCookie: trimmed };
}

/**
 * Derives read-only Zone-A Guard telemetry (`0` secret/cookie bytes) from `workspace_settings`.
 */
export function buildZoneAGuardTelemetry(
  row = null,
  { nowMs = Date.now(), dailyCap = DEFAULT_MAX_DAILY_REQUESTS } = {}
) {
  const safeCap = Number.isFinite(Number(dailyCap)) && Number(dailyCap) > 0
    ? Math.floor(Number(dailyCap))
    : DEFAULT_MAX_DAILY_REQUESTS;
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const dailyDate = row ? toAuthDateStrOrNull(row.auth_daily_date) : null;
  const rawDaily = row ? Number(row.auth_daily_requests) : 0;
  const dailyRequests = (dailyDate && dailyDate === todayUtc && Number.isFinite(rawDaily) && rawDaily > 0)
    ? Math.floor(rawDaily)
    : 0;
  const cooldownUntil = row ? toAuthIsoOrNull(row.auth_cooldown_until) : null;
  const cooldownMs = row ? toAuthTsMs(row.auth_cooldown_until) : 0;
  const leaseUntilMs = row ? toAuthTsMs(row.auth_lease_until) : 0;
  return {
    daily_requests: dailyRequests,
    daily_cap: safeCap,
    daily_date: dailyDate,
    cooldown_until: cooldownUntil,
    is_cooling_down: Boolean(cooldownMs > nowMs),
    lease_active: Boolean(leaseUntilMs > nowMs)
  };
}

/**
 * Reads the workspace's live Zone-A auth guard state (`cookie_health`, lease, cooldown, daily counter).
 */
export async function getWorkspaceAuthGuardState(sql, workspaceId, { nowMs = Date.now() } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || typeof sql !== 'function') return formatGuardStateRow(wid || 0, null, nowMs);
  try {
    const row = await fetchAuthGuardRowSql(sql, wid);
    return formatGuardStateRow(wid, row, nowMs);
  } catch (err) {
    if (isMissingAuthGuardColumnError(err)) {
      return { ...formatGuardStateRow(wid, null, nowMs), degraded: true, missingColumns: true };
    }
    throw err;
  }
}

export async function recordWorkspaceAuthCooldown(sql, workspaceId, opts = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  return recordCooldownAndReleaseSql(sql, wid, opts);
}

export const persistVaultCookieExpired = persistVaultCookieExpiredSql;
export const persistVaultCookieValid = persistVaultCookieValidSql;

export function createWorkspacePinterestAuthHooks({
  sql = null, workspaceId = null, cookieSource = '', authState = null,
  checkSharedGuard = false, guardTtlMs = 15_000, onCooldownCallback = null
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const src = typeof cookieSource === 'string' ? cookieSource.trim() : '';
  const state = authState || {
    degraded: false, degradedReason: null, consecutive412Count: 0,
    expiredPersisted: false, validatedPersisted: false, cooldownUntilMs: 0, guardCheckedAt: 0
  };
  return {
    getState: () => state,
    async beforeAuthRequest() {
      const now = Date.now();
      if (state.degraded) return { blocked: true, status: 412, reason: state.degradedReason || 'AUTH_SESSION_EXPIRED_412' };
      if (Number(state.cooldownUntilMs || 0) > now) return { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE' };
      if (checkSharedGuard && typeof sql === 'function' && wid && isVaultSource(src) && (now - Number(state.guardCheckedAt || 0)) >= guardTtlMs) {
        state.guardCheckedAt = now;
        try {
          const r = await fetchSharedGuardHealthSql(sql, wid);
          if (r) {
            if (UNHEALTHY_COOKIE_STATES.has(String(r.cookie_health || '').trim().toLowerCase())) {
              state.degraded = true; state.degradedReason = 'VAULT_EXPIRED';
              return { blocked: true, status: 412, reason: 'AUTH_SESSION_EXPIRED_412' };
            }
            const cdMs = toAuthTsMs(r.auth_cooldown_until);
            if (cdMs > now) { state.cooldownUntilMs = cdMs; return { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE' }; }
          }
        } catch (err) { if (isPgProgrammingError(err)) throw err; }
      }
      return { blocked: false };
    },
    async onAuthSuccess() {
      state.consecutive412Count = 0;
      if (!state.validatedPersisted) { state.validatedPersisted = true; await persistVaultCookieValidSql(sql, wid, src); }
      if (isVaultSource(src)) await recordAuthRequestSql(sql, wid, 1);
    },
    async onAuthFailure({ status }) {
      if (status !== 412) return { handledExpiry: false };
      state.consecutive412Count = (state.consecutive412Count || 0) + 1;
      if (state.consecutive412Count >= 3) {
        state.degraded = true; state.degradedReason = 'HTTP_412';
        if (!state.expiredPersisted) { state.expiredPersisted = true; await persistVaultCookieExpiredSql(sql, wid, src, 'HTTP 412 login required (3 consecutive)'); }
        return { handledExpiry: true };
      }
      return { handledExpiry: false };
    },
    async onAuthExpired({ reason }) {
      state.degraded = true; state.degradedReason = reason || 'HTTP_401';
      if (!state.expiredPersisted) { state.expiredPersisted = true; await persistVaultCookieExpiredSql(sql, wid, src, reason || 'HTTP 401 session expired'); }
    },
    async onAuthCooldown({ status = 429, retryAfterSec = 180, reason = 'auth_rate_limit' } = {}) {
      state.cooldownUntilMs = Math.max(Number(state.cooldownUntilMs || 0), Date.now() + (clampAuthInt(retryAfterSec, 180, 15, 3600) * 1000));
      if (isVaultSource(src) || typeof onCooldownCallback === 'function') await recordCooldownAndReleaseSql(sql, wid, { status, retryAfterSec, reason });
      if (typeof onCooldownCallback === 'function') await onCooldownCallback({ status, retryAfterSec, reason });
    }
  };
}

export async function withWorkspaceAuthSessionLease(sql, workspaceId, fnOrOpts, maybeOptsOrFn = {}) {
  const fn = typeof fnOrOpts === 'function' ? fnOrOpts : maybeOptsOrFn;
  const options = typeof fnOrOpts === 'function' ? (maybeOptsOrFn || {}) : (fnOrOpts || {});
  if (typeof fn !== 'function') throw new TypeError('withWorkspaceAuthSessionLease requires a callback function.');
  const wid = parseStrictPositiveInt(workspaceId);
  const mode = String(options.mode || 'fleet').trim().toLowerCase() === 'interactive' ? 'interactive' : 'fleet';
  const maxWaitMs = Math.max(0, Number(options.maxWaitMs ?? (mode === 'interactive' ? 4_000 : 90_000)));
  const pollMinMs = Math.max(10, Number(options.pollMinMs ?? 750));
  const pollMaxMs = Math.max(pollMinMs, Number(options.pollMaxMs ?? 1250));
  const safeTtlSec = clampAuthInt(options.ttlSeconds, 15, 5, 600);
  const safeMaxDaily = clampAuthInt(options.maxDailyRequests, DEFAULT_MAX_DAILY_REQUESTS, 1, 50_000);
  const safeOwner = makeLeaseOwner(options.ownerId);
  const signal = options.signal || null;
  const sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : sleepAbortable;
  const startedAt = Date.now();
  const deadlineMs = startedAt + maxWaitMs;
  const returnDeny = (deny) => (typeof options.onFallback === 'function' ? options.onFallback(deny) : deny);

  if (!wid || typeof sql !== 'function') return returnDeny({ acquired: false, ok: false, reason: 'invalid_args', auth_busy_degraded: false, degraded: true, mode, waitedMs: 0 });
  let acq = null;
  while (true) {
    if (signal?.aborted) return returnDeny({ acquired: false, ok: false, reason: 'aborted', auth_busy_degraded: false, degraded: true, mode, waitedMs: Date.now() - startedAt });
    acq = await tryAcquireLeaseOnceSql(sql, wid, safeOwner, safeTtlSec, safeMaxDaily);
    if (acq.acquired || acq.fastExit) break;
    const rem = deadlineMs - Date.now();
    if (rem <= 0) break;
    await sleepFn(Math.min(pollMinMs + Math.floor(Math.random() * (pollMaxMs - pollMinMs + 1)), rem), signal);
  }
  if (!acq?.acquired) {
    return returnDeny({
      acquired: false, ok: false, reason: acq?.reason || 'lease_busy', auth_busy_degraded: acq?.reason === 'lease_busy',
      degraded: true, mode, waitedMs: Date.now() - startedAt, ownerId: safeOwner,
      ...(acq?.cookieHealth ? { cookieHealth: acq.cookieHealth } : {}), ...(acq?.cooldownUntil ? { cooldownUntil: acq.cooldownUntil } : {})
    });
  }

  let released = false;
  const release = async () => {
    if (released || acq.degraded) return;
    released = true;
    await releaseLeaseOwnedSql(sql, wid, safeOwner);
  };
  const cookieSource = options.cookieSource || `workspace:${wid}:pinterest_cookie_enc`;
  const authHooks = createWorkspacePinterestAuthHooks({ sql, workspaceId: wid, cookieSource, onCooldownCallback: () => { released = true; } });
  try {
    const out = await fn({
      acquired: true, degraded: Boolean(acq.degraded), mode, workspaceId: wid, ownerId: safeOwner,
      cookieHealth: acq.cookieHealth || null, dailyRequests: acq.dailyRequests || 0, authHooks, release,
      reportCooldown: (cdOpts) => authHooks.onAuthCooldown(cdOpts),
      markExpired: (msg) => persistVaultCookieExpiredSql(sql, wid, cookieSource, msg),
      markValid: () => persistVaultCookieValidSql(sql, wid, cookieSource)
    });
    return (out && typeof out === 'object' && !Array.isArray(out) && !Buffer.isBuffer(out))
      ? { acquired: true, auth_busy_degraded: false, ...out }
      : out;
  } catch (err) {
    if (Number(err?.httpStatus ?? err?.status ?? 0) === 429) {
      await authHooks.onAuthCooldown({ status: 429, retryAfterSec: Number(err?.retryAfterSec || 180), reason: 'lease_burst_429' }).catch(() => {});
    }
    throw err;
  } finally { await release(); }
}
