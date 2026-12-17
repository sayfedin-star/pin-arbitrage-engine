/**
 * src/modules/workspaces/auth-session-lease.mjs
 *
 * Layer-3 Micro-Window PG16 HOT-Updated Workspace Auth Session Lease (`< 250 LOC`):
 * - Acquires per-workspace Zone-A lease strictly around the 1..3s HTTP burst
 * - `mode: 'fleet'` (90s wait, 750..1250ms jittered poll, fast-exit ONLY on unhealthy/cooldown/budget)
 * - `mode: 'interactive'` (4s cap -> clean Guest fallback with `auth_busy_degraded: true`)
 * - Propagates HTTP 429 cooldowns & releases lease immediately so waiting shards fast-exit
 */

import crypto from 'node:crypto';
import { sleepAbortable, toTimestampMs as parseTsMs } from '../../utils.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';

const UNHEALTHY_STATES = new Set(['expired', 'missing', 'decrypt_failed']);
const clampInt = (v, fb, min, max) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Math.round(Number(v)))) : fb);
const isVaultSource = (src) => String(src || '').trim().startsWith('workspace:');
const isMissingCol = (e) => {
  const c = String(e?.code || '').trim();
  return c === '42703' || c === '42P01' || /column\s+"?auth_(?:lease_owner|lease_until|cooldown_until|daily_date|daily_requests)"?\s+does not exist/i.test(String(e?.message || ''));
};
const isPgProgErr = (e) => /^(22|23|42)/.test(String(e?.code || '').trim()) && !isMissingCol(e);
const tsMs = (raw) => { const m = parseTsMs(raw); return Number.isFinite(m) && m > 0 ? m : 0; };

function makeLeaseOwner(ownerId) {
  const raw = String(ownerId || '').trim();
  if (raw) return raw.slice(0, 96);
  const runId = String(process.env.GITHUB_RUN_ID || 'local').trim();
  const worker = String(process.env.WORKER_INDEX ?? process.env.SHARD_NUMBER ?? '0').trim();
  return `pae-auth-${runId}-w${worker}-p${process.pid}-${crypto.randomBytes(4).toString('hex')}`.slice(0, 96);
}

export async function persistVaultCookieExpired(sql, workspaceId, cookieSource, errMsg) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !wid || !isVaultSource(cookieSource)) return;
  const safeErr = redactSecrets(String(errMsg || 'Session cookie expired')).slice(0, 128);
  try {
    await sql`UPDATE workspace_settings SET cookie_health = 'expired', cookie_checked_at = NOW(), cookie_last_error = ${safeErr}, updated_at = NOW() WHERE workspace_id = ${wid};`;
  } catch (err) {
    console.warn(`[auth-session-lease] Failed to persist expired cookie_health for ws=${wid}:`, redactSecrets(err?.message || String(err)));
  }
}

export async function persistVaultCookieValid(sql, workspaceId, cookieSource) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !wid || !isVaultSource(cookieSource)) return;
  try {
    await sql`UPDATE workspace_settings SET cookie_health = 'valid', cookie_checked_at = NOW(), cookie_last_error = NULL, updated_at = NOW() WHERE workspace_id = ${wid} AND cookie_health IN ('untested', 'expired');`;
  } catch (err) {
    console.warn(`[auth-session-lease] Failed to persist valid cookie_health for ws=${wid}:`, redactSecrets(err?.message || String(err)));
  }
}

async function recordAuthRequestSql(sql, wid, count = 1) {
  if (typeof sql !== 'function' || !wid) return;
  const c = clampInt(count, 1, 1, 1000);
  try {
    await sql`
      UPDATE workspace_settings
      SET auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date,
          auth_daily_requests = CASE WHEN auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date THEN COALESCE(auth_daily_requests, 0) + ${c} ELSE ${c} END,
          updated_at = NOW()
      WHERE workspace_id = ${wid};
    `;
  } catch (err) { if (isPgProgErr(err)) throw err; }
}

async function recordCooldownAndReleaseSql(sql, wid, { status = 429, retryAfterSec = 180, reason = '' } = {}) {
  if (typeof sql !== 'function' || !wid) return null;
  const safeSec = clampInt(retryAfterSec, 180, 15, 3600);
  const safeReason = redactSecrets(String(reason || `HTTP_${status}_AUTH_COOLDOWN`)).slice(0, 128);
  try {
    const rows = await sql`
      UPDATE workspace_settings
      SET auth_cooldown_until = GREATEST(COALESCE(auth_cooldown_until, NOW()), NOW() + (${safeSec} * INTERVAL '1 second')),
          auth_lease_owner = NULL, auth_lease_until = NULL, updated_at = NOW()
      WHERE workspace_id = ${wid} RETURNING auth_cooldown_until;
    `;
    const ms = tsMs(rows?.[0]?.auth_cooldown_until);
    return { ok: true, reason: safeReason, cooldownUntil: ms > 0 ? new Date(ms).toISOString() : new Date(Date.now() + safeSec * 1000).toISOString() };
  } catch (err) { if (isPgProgErr(err)) throw err; return null; }
}

async function tryAcquireLeaseOnce(sql, wid, safeOwner, safeTtlSec, safeMaxDaily) {
  try {
    const rows = await sql`
      UPDATE workspace_settings
      SET auth_lease_owner = ${safeOwner},
          auth_lease_until = NOW() + (${safeTtlSec} * INTERVAL '1 second'),
          auth_daily_date = CASE WHEN auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date THEN auth_daily_date ELSE (NOW() AT TIME ZONE 'UTC')::date END,
          auth_daily_requests = CASE WHEN auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date THEN COALESCE(auth_daily_requests, 0) ELSE 0 END,
          updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND COALESCE(cookie_health, 'untested') NOT IN ('expired', 'missing', 'decrypt_failed')
        AND (auth_cooldown_until IS NULL OR auth_cooldown_until <= NOW())
        AND (auth_daily_date IS DISTINCT FROM (NOW() AT TIME ZONE 'UTC')::date OR COALESCE(auth_daily_requests, 0) < ${safeMaxDaily})
        AND (auth_lease_owner IS NULL OR auth_lease_owner = ${safeOwner} OR auth_lease_until IS NULL OR auth_lease_until <= NOW())
      RETURNING cookie_health, auth_lease_owner, auth_lease_until, auth_cooldown_until, auth_daily_date, auth_daily_requests;
    `;
    const acq = Array.isArray(rows) && rows[0] ? rows[0] : null;
    if (acq) return { acquired: true, degraded: false, reason: 'acquired', cookieHealth: acq.cookie_health || null, dailyRequests: Number(acq.auth_daily_requests || 0) };
    const sel = await sql`SELECT cookie_health, auth_lease_owner, auth_lease_until, auth_cooldown_until, auth_daily_date, auth_daily_requests FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;`;
    const row = Array.isArray(sel) && sel[0] ? sel[0] : null;
    if (!row) return { acquired: true, degraded: true, reason: 'no_settings_row' };
    const now = Date.now();
    const health = row.cookie_health ? String(row.cookie_health).trim().toLowerCase() : null;
    const cdMs = tsMs(row.auth_cooldown_until);
    const today = new Date(now).toISOString().slice(0, 10);
    const dStr = row.auth_daily_date instanceof Date ? row.auth_daily_date.toISOString().slice(0, 10) : String(row.auth_daily_date || '').slice(0, 10);
    const daily = dStr === today ? Math.max(0, Math.floor(Number(row.auth_daily_requests) || 0)) : 0;
    if (health && UNHEALTHY_STATES.has(health)) return { acquired: false, fastExit: true, reason: 'cookie_unhealthy', cookieHealth: health };
    if (cdMs > now) return { acquired: false, fastExit: true, reason: 'cooldown_active', cooldownUntil: new Date(cdMs).toISOString() };
    if (daily >= safeMaxDaily) return { acquired: false, fastExit: true, reason: 'daily_budget_exhausted', dailyRequests: daily };
    return { acquired: false, fastExit: false, reason: 'lease_busy', leaseOwner: row.auth_lease_owner || null };
  } catch (err) {
    if (isMissingCol(err)) return { acquired: true, degraded: true, reason: 'missing_columns' };
    throw err;
  }
}

export function createWorkspacePinterestAuthHooks({
  sql = null, workspaceId = null, cookieSource = '', authState = null,
  checkSharedGuard = false, guardTtlMs = 15_000, onCooldownCallback = null
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const src = typeof cookieSource === 'string' ? cookieSource.trim() : '';
  const state = authState || { degraded: false, degradedReason: null, consecutive412Count: 0, expiredPersisted: false, validatedPersisted: false, cooldownUntilMs: 0, guardCheckedAt: 0 };
  return {
    getState: () => state,
    async beforeAuthRequest() {
      const now = Date.now();
      if (state.degraded) return { blocked: true, status: 412, reason: state.degradedReason || 'AUTH_SESSION_EXPIRED_412' };
      if (Number(state.cooldownUntilMs || 0) > now) return { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE' };
      if (checkSharedGuard && typeof sql === 'function' && wid && isVaultSource(src) && (now - Number(state.guardCheckedAt || 0)) >= guardTtlMs) {
        state.guardCheckedAt = now;
        try {
          const r = (await sql`SELECT cookie_health, auth_cooldown_until FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;`)?.[0];
          if (r) {
            if (UNHEALTHY_STATES.has(String(r.cookie_health || '').trim().toLowerCase())) {
              state.degraded = true; state.degradedReason = 'VAULT_EXPIRED';
              return { blocked: true, status: 412, reason: 'AUTH_SESSION_EXPIRED_412' };
            }
            const cdMs = tsMs(r.auth_cooldown_until);
            if (cdMs > now) { state.cooldownUntilMs = cdMs; return { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE' }; }
          }
        } catch (err) { if (isPgProgErr(err)) throw err; }
      }
      return { blocked: false };
    },
    async onAuthSuccess() {
      state.consecutive412Count = 0;
      if (!state.validatedPersisted) { state.validatedPersisted = true; await persistVaultCookieValid(sql, wid, src); }
      if (isVaultSource(src)) await recordAuthRequestSql(sql, wid, 1);
    },
    async onAuthFailure({ status }) {
      if (status !== 412) return { handledExpiry: false };
      state.consecutive412Count = (state.consecutive412Count || 0) + 1;
      if (state.consecutive412Count >= 3) {
        state.degraded = true; state.degradedReason = 'HTTP_412';
        if (!state.expiredPersisted) { state.expiredPersisted = true; await persistVaultCookieExpired(sql, wid, src, 'HTTP 412 login required (3 consecutive)'); }
        return { handledExpiry: true };
      }
      return { handledExpiry: false };
    },
    async onAuthExpired({ reason }) {
      state.degraded = true; state.degradedReason = reason || 'HTTP_401';
      if (!state.expiredPersisted) { state.expiredPersisted = true; await persistVaultCookieExpired(sql, wid, src, reason || 'HTTP 401 session expired'); }
    },
    async onAuthCooldown({ status = 429, retryAfterSec = 180, reason = 'auth_rate_limit' } = {}) {
      state.cooldownUntilMs = Math.max(Number(state.cooldownUntilMs || 0), Date.now() + (clampInt(retryAfterSec, 180, 15, 3600) * 1000));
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
  const safeTtlSec = clampInt(options.ttlSeconds, 15, 5, 600);
  const safeMaxDaily = clampInt(options.maxDailyRequests, 1200, 1, 50_000);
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
    acq = await tryAcquireLeaseOnce(sql, wid, safeOwner, safeTtlSec, safeMaxDaily);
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
    try { await sql`UPDATE workspace_settings SET auth_lease_owner = NULL, auth_lease_until = NULL, updated_at = NOW() WHERE workspace_id = ${wid} AND auth_lease_owner = ${safeOwner};`; }
    catch (err) { if (isPgProgErr(err)) throw err; }
  };
  const cookieSource = options.cookieSource || `workspace:${wid}:pinterest_cookie_enc`;
  const authHooks = createWorkspacePinterestAuthHooks({ sql, workspaceId: wid, cookieSource, onCooldownCallback: () => { released = true; } });
  try {
    const out = await fn({
      acquired: true, degraded: Boolean(acq.degraded), mode, workspaceId: wid, ownerId: safeOwner,
      cookieHealth: acq.cookieHealth || null, dailyRequests: acq.dailyRequests || 0, authHooks, release,
      reportCooldown: (cdOpts) => authHooks.onAuthCooldown(cdOpts),
      markExpired: (msg) => persistVaultCookieExpired(sql, wid, cookieSource, msg),
      markValid: () => persistVaultCookieValid(sql, wid, cookieSource)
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
