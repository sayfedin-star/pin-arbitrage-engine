/**
 * src/modules/workspaces/cookie-pool-sql.mjs
 *
 * Layer-3 leaf SQL primitives, canonical cookie plaintext normalization SSOT
 * (shared by `cookie-pool.mjs` and `scripts/encrypt-workspace-cookies.mjs`),
 * and strictly redacted wire formatters for `public.workspace_cookie_pool`.
 */

import { createHash } from 'node:crypto';
import { normalizePinterestCookie } from '../../utils.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import {
  AIMD_RPS_POLICY, ANTI_BAN_RECOMMENDED_MAX_IPS_PER_COOKIE, AUTO_ADAPTIVE_SHARDS_PER_COOKIE,
  computeAutoAdaptiveShardsPerCookie, shouldWarnManualShardCapAntiBan
} from '../../lib/cookie-runtime-policy.mjs';
import {
  DEFAULT_WORKSPACE_ID, DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE,
  computeWorkspaceZoneRoutingMode, normalizeAuthMaxShardsPerCookie
} from './settings-helpers.mjs';
import {
  aggregatePoolGuardTelemetry, buildZoneAGuardTelemetry,
  resolveTodayDailyRequests, toAuthIsoOrNull, toAuthTsMs
} from './auth-session-sql.mjs';

const MAX_COOKIE_LABEL_LEN = 64;

/**
 * Canonicalizes a Pinterest cookie plaintext string for deterministic fingerprinting
 * (sole Layer-3 SSOT consumed by HKDF-HMAC and transient SHA-256 fingerprint helpers):
 * trims, normalizes via `normalizePinterestCookie(..., { authFlag: 1 })`, deduplicates, sorts, and rejoins.
 */
export function normalizeCookiePlaintextForFingerprint(rawPlaintext) {
  const trimmed = typeof rawPlaintext === 'string' ? rawPlaintext.trim() : '';
  if (!trimmed) return '';
  const normalized = normalizePinterestCookie(trimmed, { authFlag: 1 });
  if (!normalized) return trimmed;
  const uniqueParts = Array.from(
    new Set(normalized.split(';').map((part) => part.trim()).filter(Boolean))
  ).sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
  return uniqueParts.length > 0 ? uniqueParts.join('; ') : trimmed;
}

/**
 * Computes the 64-char lowercase hex SHA-256 fingerprint of a normalized Pinterest cookie.
 */
export function computeCookieFingerprint(rawPlaintext) {
  const canonical = normalizeCookiePlaintextForFingerprint(rawPlaintext);
  return canonical ? createHash('sha256').update(canonical, 'utf8').digest('hex') : null;
}

/**
 * Strips control characters and clamps a pool cookie label to `<= 64` chars.
 */
export function sanitizeCookieLabel(rawLabel) {
  if (rawLabel === undefined || rawLabel === null) return '';
  return String(rawLabel).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, MAX_COOKIE_LABEL_LEN);
}

const parseAimdTargetRps = (raw) => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= AIMD_RPS_POLICY.minRps && n <= 10.0 ? Number(n.toFixed(4)) : AIMD_RPS_POLICY.defaultRps;
};
const parseAimdGeneration = (raw) => (Number.isInteger(Number(raw)) && Number(raw) >= 1 ? Number(raw) : 1);
const parseBackoffStrikeCount = (raw) => (Number.isInteger(Number(raw)) && Number(raw) >= 0 ? Number(raw) : 0);

function resolveMinHealthyTargetRps(rows, nowMs = Date.now()) {
  let minRps = Infinity;
  for (const row of (Array.isArray(rows) ? rows : [])) {
    if (!row || typeof row !== 'object' || row.is_enabled === false) continue;
    const health = String(row.cookie_health || 'untested').trim().toLowerCase();
    if ((health !== 'valid' && health !== 'untested') || toAuthTsMs(row.auth_cooldown_until) > nowMs) continue;
    const rps = parseAimdTargetRps(row.aimd_target_rps);
    if (rps < minRps) minRps = rps;
  }
  return Number.isFinite(minRps) ? minRps : AIMD_RPS_POLICY.defaultRps;
}

/**
 * Projects a `workspace_cookie_pool` row to a strictly redacted wire object (`0` secrets/hashes).
 */
export function formatPoolCookieRow(row, { nowMs = Date.now() } = {}) {
  if (!row || typeof row !== 'object') return null;
  const cdMs = toAuthTsMs(row.auth_cooldown_until);
  const isCoolingDown = cdMs > nowMs;
  const { dailyDate, dailyRequests } = resolveTodayDailyRequests(row, nowMs);
  const rawHealth = String(row.cookie_health || 'untested').trim().toLowerCase();
  const cookieHealth = ['untested', 'valid', 'expired', 'decrypt_failed'].includes(rawHealth) ? rawHealth : 'untested';
  return {
    id: Number(row.id),
    workspace_id: Number(row.workspace_id || DEFAULT_WORKSPACE_ID),
    label: sanitizeCookieLabel(row.label),
    is_enabled: row.is_enabled !== false,
    cookie_health: cookieHealth,
    cookie_checked_at: toAuthIsoOrNull(row.cookie_checked_at),
    cookie_last_error: row.cookie_last_error ? String(row.cookie_last_error) : null,
    auth_cooldown_until: toAuthIsoOrNull(row.auth_cooldown_until),
    is_cooling_down: isCoolingDown,
    cooldown_remaining_sec: isCoolingDown ? Math.ceil((cdMs - nowMs) / 1000) : 0,
    auth_daily_date: dailyDate,
    auth_daily_requests: dailyRequests,
    aimd_target_rps: parseAimdTargetRps(row.aimd_target_rps),
    aimd_generation: parseAimdGeneration(row.aimd_generation),
    backoff_strike_count: parseBackoffStrikeCount(row.backoff_strike_count),
    created_at: toAuthIsoOrNull(row.created_at),
    updated_at: toAuthIsoOrNull(row.updated_at)
  };
}

/**
 * Projects an array of `workspace_cookie_pool` rows into the canonical redacted workspace summary.
 */
export function buildCookiePoolSummaryProjection(rows, {
  workspaceId = DEFAULT_WORKSPACE_ID, guestOnlyDiscovery = false,
  authMaxConcurrentShardsPerCookie = AUTO_ADAPTIVE_SHARDS_PER_COOKIE, queueDepth = 0, nowMs = Date.now()
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId) || DEFAULT_WORKSPACE_ID;
  const agg = aggregatePoolGuardTelemetry(rows, { nowMs });
  const manual = normalizeAuthMaxShardsPerCookie(authMaxConcurrentShardsPerCookie, AUTO_ADAPTIVE_SHARDS_PER_COOKIE);
  const minTargetRps = resolveMinHealthyTargetRps(rows, nowMs);
  const effectiveShardsPerCookie = manual ?? computeAutoAdaptiveShardsPerCookie({
    healthyCookieCount: agg.healthyCount, queueDepth, minTargetRps
  });
  return {
    workspace_id: wid,
    has_cookie: agg.hasCookie,
    is_configured: agg.hasCookie,
    ...(agg.misconfigured ? { misconfigured: true } : {}),
    guest_only_discovery: Boolean(guestOnlyDiscovery === true),
    preview: agg.hasCookie ? '[CONFIGURED]' : '',
    cookie_health: agg.cookieHealth,
    cookie_checked_at: agg.cookieCheckedAt,
    cookie_last_error: agg.cookieLastError,
    zone_routing_mode: computeWorkspaceZoneRoutingMode({
      hasCookie: agg.hasCookie, cookieHealth: agg.cookieHealth,
      decryptFailed: agg.misconfigured, guestOnlyDiscovery: Boolean(guestOnlyDiscovery === true)
    }),
    pool_size: agg.poolSize,
    enabled_count: agg.enabledCount,
    healthy_count: agg.healthyCount,
    cooling_count: agg.coolingCount,
    expired_count: agg.expiredCount,
    auth_max_concurrent_shards_per_cookie: manual,
    auto_adaptive_shards: manual === null,
    effective_shards_per_cookie: effectiveShardsPerCookie,
    anti_ban_warning: shouldWarnManualShardCapAntiBan({
      healthyCookieCount: agg.healthyCount,
      manualShardsPerCookie: manual,
      recommendedMaxIps: ANTI_BAN_RECOMMENDED_MAX_IPS_PER_COOKIE
    }),
    min_target_rps: minTargetRps,
    zone_a_guard: buildZoneAGuardTelemetry(rows, { nowMs })
  };
}

export async function selectWorkspaceCookiePoolRowsSql(sql, wid, { includeEnc = false, enabledOnly = false } = {}) {
  const enabledClause = enabledOnly ? sql`AND is_enabled = TRUE` : sql``;
  const rows = includeEnc
    ? await sql`
        SELECT id, workspace_id, label, cookie_enc, is_enabled, cookie_health, cookie_checked_at, cookie_last_error,
          auth_cooldown_until, auth_daily_date, auth_daily_requests, aimd_target_rps, aimd_generation, backoff_strike_count, created_at, updated_at
        FROM workspace_cookie_pool
        WHERE workspace_id = ${wid} ${enabledClause}
        ORDER BY id ASC;
      `
    : await sql`
        SELECT id, workspace_id, label, is_enabled, cookie_health, cookie_checked_at, cookie_last_error,
          auth_cooldown_until, auth_daily_date, auth_daily_requests, aimd_target_rps, aimd_generation, backoff_strike_count, created_at, updated_at
        FROM workspace_cookie_pool
        WHERE workspace_id = ${wid} ${enabledClause}
        ORDER BY id ASC;
      `;
  return Array.isArray(rows) ? rows : [];
}

export async function selectWorkspaceCookieRowByIdSql(sql, wid, cookieId, { includeEnc = false } = {}) {
  const cid = parseStrictPositiveInt(cookieId);
  if (!cid) return null;
  const rows = includeEnc
    ? await sql`
        SELECT id, workspace_id, label, cookie_enc, is_enabled, cookie_health, cookie_checked_at, cookie_last_error,
          auth_cooldown_until, auth_daily_date, auth_daily_requests, aimd_target_rps, aimd_generation, backoff_strike_count, created_at, updated_at
        FROM workspace_cookie_pool
        WHERE id = ${cid} AND workspace_id = ${wid}
        LIMIT 1;
      `
    : await sql`
        SELECT id, workspace_id, label, is_enabled, cookie_health, cookie_checked_at, cookie_last_error,
          auth_cooldown_until, auth_daily_date, auth_daily_requests, aimd_target_rps, aimd_generation, backoff_strike_count, created_at, updated_at
        FROM workspace_cookie_pool
        WHERE id = ${cid} AND workspace_id = ${wid}
        LIMIT 1;
      `;
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

export async function selectWorkspaceCookiesForUpdateSql(tx, wid) {
  const rows = await tx`
    SELECT id, cookie_enc, cookie_fingerprint
    FROM workspace_cookie_pool
    WHERE workspace_id = ${wid}
    ORDER BY id ASC
    FOR UPDATE;
  `;
  return Array.isArray(rows) ? rows : [];
}

export async function backfillCookieFingerprintSql(tx, wid, cookieId, fingerprint) {
  await tx`
    UPDATE workspace_cookie_pool
    SET cookie_fingerprint = ${fingerprint}, updated_at = NOW()
    WHERE id = ${cookieId} AND workspace_id = ${wid} AND cookie_fingerprint IS DISTINCT FROM ${fingerprint};
  `;
}

export async function insertWorkspaceCookieSql(tx, { wid, label, cookieEnc, fingerprint, isEnabled = true }) {
  const rows = await tx`
    INSERT INTO workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_fingerprint, is_enabled, cookie_health, created_at, updated_at)
    VALUES (${wid}, ${label}, ${cookieEnc}, ${fingerprint}, ${Boolean(isEnabled)}, 'untested', NOW(), NOW())
    RETURNING id, workspace_id, label, is_enabled, cookie_health, cookie_checked_at, cookie_last_error,
      auth_cooldown_until, auth_daily_date, auth_daily_requests, aimd_target_rps, aimd_generation, backoff_strike_count, created_at, updated_at;
  `;
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

export async function updateWorkspaceCookieMetaSql(sql, wid, cookieId, { label = undefined, isEnabled = undefined } = {}) {
  const cid = parseStrictPositiveInt(cookieId);
  if (!cid) return null;
  const hasLabel = label !== undefined;
  const hasEnabled = typeof isEnabled === 'boolean';
  if (!hasLabel && !hasEnabled) return selectWorkspaceCookieRowByIdSql(sql, wid, cid);
  const cleanLabel = hasLabel ? sanitizeCookieLabel(label) : null;
  const rows = await sql`
    UPDATE workspace_cookie_pool
    SET label = CASE WHEN ${hasLabel} THEN ${cleanLabel} ELSE label END,
        is_enabled = CASE WHEN ${hasEnabled} THEN ${Boolean(isEnabled)} ELSE is_enabled END,
        updated_at = NOW()
    WHERE id = ${cid} AND workspace_id = ${wid}
    RETURNING id, workspace_id, label, is_enabled, cookie_health, cookie_checked_at, cookie_last_error,
      auth_cooldown_until, auth_daily_date, auth_daily_requests, aimd_target_rps, aimd_generation, backoff_strike_count, created_at, updated_at;
  `;
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

export async function deleteWorkspaceCookieSql(sql, wid, cookieId) {
  const cid = parseStrictPositiveInt(cookieId);
  if (!cid) return null;
  const rows = await sql`DELETE FROM workspace_cookie_pool WHERE id = ${cid} AND workspace_id = ${wid} RETURNING id;`;
  return Array.isArray(rows) && rows[0] ? Number(rows[0].id) : null;
}

export async function deleteAllWorkspaceCookiesSql(sql, wid) {
  const rows = await sql`DELETE FROM workspace_cookie_pool WHERE workspace_id = ${wid} RETURNING id;`;
  return Array.isArray(rows) ? rows.length : 0;
}

export async function updateWorkspaceCookieProbeHealthSql(sql, wid, cookieId, { cookieHealth, cookieLastError = null, preserveHealth = false }) {
  const cid = parseStrictPositiveInt(cookieId);
  if (!cid) return null;
  const safeErr = cookieLastError == null ? null : String(cookieLastError).slice(0, 128);
  const rows = preserveHealth
    ? await sql`
        UPDATE workspace_cookie_pool
        SET cookie_health = COALESCE(NULLIF(cookie_health, ''), 'untested'), cookie_last_error = ${safeErr}, updated_at = NOW()
        WHERE id = ${cid} AND workspace_id = ${wid}
        RETURNING id, workspace_id, label, is_enabled, cookie_health, cookie_checked_at, cookie_last_error,
          auth_cooldown_until, auth_daily_date, auth_daily_requests, aimd_target_rps, aimd_generation, backoff_strike_count, created_at, updated_at;
      `
    : await sql`
        UPDATE workspace_cookie_pool
        SET cookie_health = ${cookieHealth}, cookie_checked_at = NOW(), cookie_last_error = ${safeErr}, updated_at = NOW()
        WHERE id = ${cid} AND workspace_id = ${wid}
        RETURNING id, workspace_id, label, is_enabled, cookie_health, cookie_checked_at, cookie_last_error,
          auth_cooldown_until, auth_daily_date, auth_daily_requests, aimd_target_rps, aimd_generation, backoff_strike_count, created_at, updated_at;
      `;
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

/**
 * Deterministic 32-bit unsigned FNV-1a + avalanche mix of `(shardIndex, cookieId)`.
 * Distributes shards failing off Cookie `#0` evenly across `#1..#(K-1)` instead of stampeding onto `#1`.
 */
function computeShardFailoverHash(shardIndex, cookieId) {
  const s = Math.max(0, Math.floor(Number(shardIndex) || 0)) >>> 0;
  const c = Math.max(0, Math.floor(Number(cookieId) || 0)) >>> 0;
  let h = 0x811c9dc5;
  const mix = (n) => {
    h ^= (n & 0xff); h = Math.imul(h, 0x01000193);
    h ^= ((n >>> 8) & 0xff); h = Math.imul(h, 0x01000193);
    h ^= ((n >>> 16) & 0xff); h = Math.imul(h, 0x01000193);
    h ^= ((n >>> 24) & 0xff); h = Math.imul(h, 0x01000193);
  };
  mix(s);
  mix(c ^ 0x9e3779b9);
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export const normalizeCookiePlaintextForFingerprintForTest = normalizeCookiePlaintextForFingerprint;
export const computeShardFailoverHashForTest = computeShardFailoverHash;

/**
 * Assigns primary slot `pool[shardIndex % pool.length]` (`ORDER BY id ASC`) and orders
 * backup cookies deterministically via `computeShardFailoverHash(shardIndex, cookie.id)`.
 */
export function orderPoolForShard(poolEntries, shardIndex = 0) {
  const sorted = (Array.isArray(poolEntries) ? poolEntries : [])
    .filter((entry) => entry && typeof entry === 'object' && Number.isInteger(Number(entry.id)) && Number(entry.id) > 0)
    .slice()
    .sort((a, b) => Number(a.id) - Number(b.id));
  if (sorted.length <= 1) return sorted;

  const cleanShard = Math.max(0, Math.floor(Number(shardIndex) || 0));
  const primaryIdx = cleanShard % sorted.length;
  const primary = sorted[primaryIdx];
  const backups = sorted
    .filter((_, idx) => idx !== primaryIdx)
    .map((entry) => ({ entry, hash: computeShardFailoverHash(cleanShard, Number(entry.id)) }))
    .sort((a, b) => (a.hash !== b.hash ? a.hash - b.hash : Number(a.entry.id) - Number(b.entry.id)))
    .map((item) => item.entry);
  return [primary, ...backups];
}

export async function fetchWorkspaceCookiePolicySql(sql, wid) {
  if (typeof sql !== 'function') {
    return { guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE };
  }
  const rows = await sql`
    SELECT COALESCE(guest_only_discovery, FALSE) AS guest_only_discovery, auth_max_concurrent_shards_per_cookie
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1;
  `;
  const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
  return {
    guest_only_discovery: Boolean(row?.guest_only_discovery === true),
    auth_max_concurrent_shards_per_cookie: normalizeAuthMaxShardsPerCookie(
      row?.auth_max_concurrent_shards_per_cookie,
      DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE
    )
  };
}
