/**
 * src/modules/workspaces/auth-session-guard.mjs
 *
 * Layer-3 Shared PG16 Zone-A Auth Session Coordinator (`workspace_settings` HOT columns):
 * - Serializes/bounds cross-workflow `_pinterest_sess` usage via `auth_lease_owner`/`auth_lease_until`
 * - Propagates `429`/`403` cooldowns immediately across shards via `auth_cooldown_until`
 * - Tracks UTC daily authenticated request counts via `auth_daily_date`/`auth_daily_requests`
 * - Degrades gracefully on pre-migration `42703` missing columns or empty mock rows without
 *   swallowing real PostgreSQL errors.
 */

import { toTimestampMs as parseTsMs } from '../../utils.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import {
  withWorkspaceAuthSessionLease,
  createWorkspacePinterestAuthHooks
} from './auth-session-lease.mjs';

export {
  withWorkspaceAuthSessionLease,
  createWorkspacePinterestAuthHooks
};

const DEFAULT_LEASE_TTL_SEC = 45;
export const DEFAULT_MAX_DAILY_REQUESTS = 1200;
const DEFAULT_COOLDOWN_SEC = 180;
const UNHEALTHY_COOKIE_STATES = new Set(['expired', 'missing', 'decrypt_failed']);
const ENCRYPTED_COOKIE_PREFIX_RE = /^enc:v\d+:/i;
const CONTROL_CHAR_RE = /[\r\n\0]/;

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

function isMissingAuthGuardColumnError(err) {
  const code = String(err?.code || '').trim();
  if (code === '42703' || code === '42P01') return true;
  const msg = String(err?.message || '');
  return /column\s+"?auth_(?:lease_owner|lease_until|cooldown_until|daily_date|daily_requests)"?\s+does not exist/i.test(msg);
}

function isPgProgrammingError(err) {
  const code = String(err?.code || '').trim();
  return /^(22|23|42)/.test(code) && !isMissingAuthGuardColumnError(err);
}

function toTimestampMs(raw) {
  const ms = parseTsMs(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function toIsoOrNull(raw) {
  const ms = toTimestampMs(raw);
  return ms > 0 ? new Date(ms).toISOString() : null;
}

function toDateStrOrNull(raw) {
  if (!raw) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? raw.toISOString().slice(0, 10) : null;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const ms = toTimestampMs(s);
  return ms > 0 ? new Date(ms).toISOString().slice(0, 10) : null;
}

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeOwnerId(ownerId) {
  const raw = String(ownerId || '').trim();
  if (raw) return raw.slice(0, 96);
  const runId = String(process.env.GITHUB_RUN_ID || 'local').trim();
  const worker = String(process.env.WORKER_INDEX ?? process.env.SHARD_NUMBER ?? '0').trim();
  return `pae-auth-${runId}-w${worker}-p${process.pid}`.slice(0, 96);
}

function handleAuthMutationError(err, wid, label, baseResult) {
  if (isMissingAuthGuardColumnError(err)) return { ...baseResult, degraded: true, missingColumns: true };
  if (isPgProgrammingError(err)) throw err;
  console.warn(`[auth-session-guard] ${label} failed for ws=${wid}:`, redactSecrets(err?.message || String(err)));
  return { ...baseResult, transient: true };
}

function formatGuardStateRow(wid, row, nowMs) {
  if (!row || typeof row !== 'object') {
    return {
      workspaceId: wid, rowFound: false, cookieHealth: null, leaseOwner: null, leaseUntil: null,
      leaseActive: false, cooldownUntil: null, cooldownActive: false, cooldownRemainingSec: 0,
      dailyDate: null, dailyRequests: 0, degraded: false
    };
  }
  const leaseUntilMs = toTimestampMs(row.auth_lease_until);
  const cooldownUntilMs = toTimestampMs(row.auth_cooldown_until);
  const dailyDateStr = toDateStrOrNull(row.auth_daily_date);
  const isTodayUtc = dailyDateStr === new Date(nowMs).toISOString().slice(0, 10);
  const rawDaily = Number(row.auth_daily_requests);
  const dailyRequests = isTodayUtc && Number.isFinite(rawDaily) && rawDaily > 0 ? Math.floor(rawDaily) : 0;

  return {
    workspaceId: wid, rowFound: true,
    cookieHealth: row.cookie_health ? String(row.cookie_health).trim().toLowerCase() : null,
    leaseOwner: row.auth_lease_owner ? String(row.auth_lease_owner) : null,
    leaseUntil: toIsoOrNull(row.auth_lease_until),
    leaseActive: Boolean(row.auth_lease_owner && leaseUntilMs > nowMs),
    cooldownUntil: toIsoOrNull(row.auth_cooldown_until),
    cooldownActive: Boolean(cooldownUntilMs > nowMs),
    cooldownRemainingSec: cooldownUntilMs > nowMs ? Math.ceil((cooldownUntilMs - nowMs) / 1000) : 0,
    dailyDate: dailyDateStr, dailyRequests, degraded: false
  };
}

/**
 * Derives read-only Zone-A Guard telemetry (`0` secret/cookie bytes) from
 * `workspace_settings` (`auth_daily_requests`, `auth_daily_date`, `auth_cooldown_until`, `auth_lease_until`).
 */
export function buildZoneAGuardTelemetry(
  row = null,
  { nowMs = Date.now(), dailyCap = DEFAULT_MAX_DAILY_REQUESTS } = {}
) {
  const safeCap = Number.isFinite(Number(dailyCap)) && Number(dailyCap) > 0
    ? Math.floor(Number(dailyCap))
    : DEFAULT_MAX_DAILY_REQUESTS;
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const dailyDate = row ? toDateStrOrNull(row.auth_daily_date) : null;
  const rawDaily = row ? Number(row.auth_daily_requests) : 0;
  const dailyRequests = (dailyDate && dailyDate === todayUtc && Number.isFinite(rawDaily) && rawDaily > 0)
    ? Math.floor(rawDaily)
    : 0;
  const cooldownUntil = row ? toIsoOrNull(row.auth_cooldown_until) : null;
  const cooldownMs = row ? toTimestampMs(row.auth_cooldown_until) : 0;
  const leaseUntilMs = row ? toTimestampMs(row.auth_lease_until) : 0;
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
  if (!wid || typeof sql !== 'function') {
    return formatGuardStateRow(wid || 0, null, nowMs);
  }
  try {
    const rows = await sql`
      SELECT
        cookie_health,
        auth_lease_owner,
        auth_lease_until,
        auth_cooldown_until,
        auth_daily_date,
        auth_daily_requests
      FROM workspace_settings
      WHERE workspace_id = ${wid}
      LIMIT 1;
    `;
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    return formatGuardStateRow(wid, row, nowMs);
  } catch (err) {
    if (isMissingAuthGuardColumnError(err)) {
      return { ...formatGuardStateRow(wid, null, nowMs), degraded: true, missingColumns: true };
    }
    throw err;
  }
}

/**
 * Atomically acquires (or renews) the per-workspace Zone-A auth lease on `workspace_settings`.
 * Refuses acquisition when `cookie_health` is unhealthy, `auth_cooldown_until` is active,
 * daily UTC request budget is exhausted, or another worker holds an unexpired lease.
 */
export async function acquireWorkspaceAuthLease(
  sql,
  workspaceId,
  {
    ownerId = '',
    ttlSeconds = DEFAULT_LEASE_TTL_SEC,
    maxDailyRequests = DEFAULT_MAX_DAILY_REQUESTS,
    nowMs = Date.now(),
    cookie = undefined,
    requireCookie = false
  } = {}
) {
  const wid = parseStrictPositiveInt(workspaceId);
  const safeOwner = normalizeOwnerId(ownerId);
  if (!wid || typeof sql !== 'function') {
    return { acquired: false, reason: 'invalid_args', ownerId: safeOwner };
  }
  if (requireCookie === true || cookie !== undefined) {
    const cookieCheck = validateNonEmptyDecryptedCookie(cookie);
    if (!cookieCheck.ok) {
      return {
        acquired: false,
        reason: 'invalid_cookie',
        cookieReason: cookieCheck.reason,
        ownerId: safeOwner
      };
    }
  }
  const safeTtlSec = clampInt(ttlSeconds, DEFAULT_LEASE_TTL_SEC, 5, 600);
  const safeMaxDaily = clampInt(maxDailyRequests, DEFAULT_MAX_DAILY_REQUESTS, 1, 50_000);

  try {
    const rows = await sql`
      UPDATE workspace_settings
      SET
        auth_lease_owner = ${safeOwner},
        auth_lease_until = NOW() + (${safeTtlSec} * INTERVAL '1 second'),
        auth_daily_date = CASE
          WHEN auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date THEN auth_daily_date
          ELSE (NOW() AT TIME ZONE 'UTC')::date
        END,
        auth_daily_requests = CASE
          WHEN auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date THEN COALESCE(auth_daily_requests, 0)
          ELSE 0
        END,
        updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND COALESCE(cookie_health, 'untested') NOT IN ('expired', 'missing', 'decrypt_failed')
        AND (auth_cooldown_until IS NULL OR auth_cooldown_until <= NOW())
        AND (
          auth_daily_date IS DISTINCT FROM (NOW() AT TIME ZONE 'UTC')::date
          OR COALESCE(auth_daily_requests, 0) < ${safeMaxDaily}
        )
        AND (
          auth_lease_owner IS NULL
          OR auth_lease_owner = ${safeOwner}
          OR auth_lease_until IS NULL
          OR auth_lease_until <= NOW()
        )
      RETURNING
        cookie_health,
        auth_lease_owner,
        auth_lease_until,
        auth_cooldown_until,
        auth_daily_date,
        auth_daily_requests;
    `;
    const acquiredRow = Array.isArray(rows) && rows[0] ? rows[0] : null;
    if (acquiredRow) {
      const state = formatGuardStateRow(wid, acquiredRow, nowMs);
      return {
        acquired: true,
        reason: 'acquired',
        ownerId: safeOwner,
        leaseUntil: state.leaseUntil,
        dailyRequests: state.dailyRequests,
        cookieHealth: state.cookieHealth,
        state
      };
    }

    const state = await getWorkspaceAuthGuardState(sql, wid, { nowMs });
    if (!state.rowFound) return { acquired: true, degraded: true, reason: 'no_settings_row', ownerId: safeOwner, state };
    const deny = (reason, extra = {}) => ({ acquired: false, reason, ownerId: safeOwner, state, ...extra });
    if (state.cookieHealth && UNHEALTHY_COOKIE_STATES.has(state.cookieHealth)) return deny('cookie_unhealthy', { cookieHealth: state.cookieHealth });
    if (state.cooldownActive) return deny('cooldown_active', { cooldownUntil: state.cooldownUntil });
    if (state.dailyRequests >= safeMaxDaily) return deny('daily_budget_exhausted', { dailyRequests: state.dailyRequests, maxDailyRequests: safeMaxDaily });
    return deny('lease_busy', { leaseOwner: state.leaseOwner, leaseUntil: state.leaseUntil });
  } catch (err) {
    if (isMissingAuthGuardColumnError(err)) {
      return { acquired: true, degraded: true, missingColumns: true, reason: 'missing_columns', ownerId: safeOwner };
    }
    throw err;
  }
}

/**
 * Releases a workspace's Zone-A auth lease strictly if owned by `ownerId`.
 */
export async function releaseWorkspaceAuthLease(sql, workspaceId, ownerId) {
  const wid = parseStrictPositiveInt(workspaceId);
  const safeOwner = String(ownerId || '').trim().slice(0, 96);
  if (!wid || !safeOwner || typeof sql !== 'function') {
    return { released: false, skipped: true };
  }
  try {
    const rows = await sql`
      UPDATE workspace_settings
      SET
        auth_lease_owner = NULL,
        auth_lease_until = NULL,
        updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND auth_lease_owner = ${safeOwner}
      RETURNING workspace_id;
    `;
    return { released: Array.isArray(rows) && rows.length > 0 };
  } catch (err) {
    return handleAuthMutationError(err, wid, 'Lease release', { released: false });
  }
}

/**
 * Atomically increments the workspace's UTC daily authenticated request counter on `workspace_settings`.
 */
export async function recordWorkspaceAuthRequest(sql, workspaceId, { count = 1 } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const safeCount = clampInt(count, 1, 1, 1000);
  if (!wid || typeof sql !== 'function') return { ok: false, skipped: true };
  try {
    const rows = await sql`
      UPDATE workspace_settings
      SET
        auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date,
        auth_daily_requests = CASE
          WHEN auth_daily_date = (NOW() AT TIME ZONE 'UTC')::date
          THEN COALESCE(auth_daily_requests, 0) + ${safeCount}
          ELSE ${safeCount}
        END,
        updated_at = NOW()
      WHERE workspace_id = ${wid}
      RETURNING auth_daily_date, auth_daily_requests;
    `;
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    return { ok: true, dailyDate: toDateStrOrNull(row?.auth_daily_date), dailyRequests: Number(row?.auth_daily_requests || safeCount) };
  } catch (err) {
    return handleAuthMutationError(err, wid, 'Daily counter update', { ok: false });
  }
}

/**
 * Records a workspace-wide monotonic auth cooldown (`auth_cooldown_until`) on Auth `429`/`403`
 * and releases any held lease without flipping `cookie_health` to `'expired'`.
 */
export async function recordWorkspaceAuthCooldown(
  sql,
  workspaceId,
  { status = 429, retryAfterSec = DEFAULT_COOLDOWN_SEC, reason = '' } = {}
) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || typeof sql !== 'function') return { ok: false, skipped: true };
  const safeSec = clampInt(retryAfterSec, DEFAULT_COOLDOWN_SEC, 15, 3600);
  const safeStatus = clampInt(status, 429, 400, 599);
  const safeReason = redactSecrets(String(reason || `HTTP_${safeStatus}_AUTH_COOLDOWN`)).slice(0, 128);
  try {
    const rows = await sql`
      UPDATE workspace_settings
      SET
        auth_cooldown_until = GREATEST(
          COALESCE(auth_cooldown_until, NOW()),
          NOW() + (${safeSec} * INTERVAL '1 second')
        ),
        auth_lease_owner = NULL,
        auth_lease_until = NULL,
        updated_at = NOW()
      WHERE workspace_id = ${wid}
      RETURNING auth_cooldown_until;
    `;
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    return {
      ok: true, status: safeStatus, retryAfterSec: safeSec, reason: safeReason,
      cooldownUntil: toIsoOrNull(row?.auth_cooldown_until) || new Date(Date.now() + safeSec * 1000).toISOString()
    };
  } catch (err) {
    return handleAuthMutationError(err, wid, 'Cooldown update', { ok: false });
  }
}
