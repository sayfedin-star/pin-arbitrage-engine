/**
 * scripts/lib/overnight-digest-queries.mjs
 *
 * Stage 8 Overnight Digest live PG16 SQL telemetry collectors (`<= 245/418 NL`, 0 SCCs):
 *   1. Re-exports Phase 1A (`./overnight-digest-phase1a-sql.mjs`) & Phase 1B (`./overnight-digest-phase1b-sql.mjs`)
 *   2. `workspace_cookie_pool` observability health & today's daily requests (ZERO `daily_cap`)
 *   3. Wake-Shield missed-rescue state latch (`trends_cache`: `overnight_state` `wake_shield_state`)
 *   4. PG16 database & top-10 public base table sizes + delta vs latest prior overnight digest
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { parseJsonObject, roundTo } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import {
  OVERNIGHT_STATE_CACHE_KIND,
  readLatestPreviousOvernightDigest
} from '../../src/modules/overnight/overnight-state-store.mjs';
import { collectPhase1AAuthTelemetry } from './overnight-digest-phase1a-sql.mjs';
import {
  collectPhase1BTelemetry,
  collectPhase1BStampedStubTelemetry,
  collectPhase1BWorkBatchOrphans
} from './overnight-digest-phase1b-sql.mjs';

export {
  collectPhase1AAuthTelemetry,
  collectPhase1BTelemetry,
  collectPhase1BStampedStubTelemetry,
  collectPhase1BWorkBatchOrphans
};

const WAKE_SHIELD_STATE_KEY = 'wake_shield_state';
const WAKE_SHIELD_STATE_TTL_MS = 365 * 86_400_000;

function toNonNegInt(val) {
  if (typeof val === 'boolean') return 0;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function toSafeBigIntNumber(val) {
  if (typeof val === 'boolean') return 0;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

export async function collectCookiePoolTelemetry(sql, { utcDate, workspaceId, warnings }) {
  const base = {
    total_cookies: 0, enabled_cookies: 0, healthy_count: 0,
    cooldown_count: 0, expired_count: 0, total_daily_requests: 0, max_cookie_daily_requests: 0,
    aimd_floor_latched_count: 0, min_aimd_target_rps: null
  };
  if (typeof sql !== 'function') return base;
  try {
    const rows = await sql`
      SELECT
        COUNT(*)::int AS total_cookies,
        COUNT(*) FILTER (WHERE is_enabled = TRUE)::int AS enabled_cookies,
        COUNT(*) FILTER (
          WHERE is_enabled = TRUE
            AND cookie_health IN ('valid', 'untested')
            AND (auth_cooldown_until IS NULL OR auth_cooldown_until <= NOW())
        )::int AS healthy_count,
        COUNT(*) FILTER (
          WHERE is_enabled = TRUE AND auth_cooldown_until IS NOT NULL AND auth_cooldown_until > NOW()
        )::int AS cooldown_count,
        COUNT(*) FILTER (WHERE cookie_health IN ('expired', 'decrypt_failed'))::int AS expired_count,
        COALESCE(SUM(CASE WHEN auth_daily_date = ${utcDate}::date THEN GREATEST(0, COALESCE(auth_daily_requests, 0)) ELSE 0 END), 0)::bigint AS total_daily_requests,
        COALESCE(MAX(CASE WHEN auth_daily_date = ${utcDate}::date THEN GREATEST(0, COALESCE(auth_daily_requests, 0)) ELSE 0 END), 0)::int AS max_cookie_daily_requests,
        COUNT(*) FILTER (
          WHERE is_enabled = TRUE
            AND cookie_health IN ('valid', 'untested')
            AND aimd_target_rps <= 0.5
            AND backoff_strike_count = 0
        )::int AS aimd_floor_latched_count,
        MIN(aimd_target_rps) FILTER (
          WHERE is_enabled = TRUE AND cookie_health IN ('valid', 'untested')
        )::double precision AS min_aimd_target_rps
      FROM public.workspace_cookie_pool
      WHERE (${workspaceId}::int IS NULL OR workspace_id = ${workspaceId}::int);
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return base;
    const rawMinRps = row.min_aimd_target_rps;
    const minAimdTargetRps = (rawMinRps !== null && rawMinRps !== undefined && Number.isFinite(Number(rawMinRps)))
      ? roundTo(Number(rawMinRps), 2)
      : null;
    return {
      total_cookies: toNonNegInt(row.total_cookies),
      enabled_cookies: toNonNegInt(row.enabled_cookies),
      healthy_count: toNonNegInt(row.healthy_count),
      cooldown_count: toNonNegInt(row.cooldown_count),
      expired_count: toNonNegInt(row.expired_count),
      total_daily_requests: toSafeBigIntNumber(row.total_daily_requests),
      max_cookie_daily_requests: toNonNegInt(row.max_cookie_daily_requests),
      aimd_floor_latched_count: toNonNegInt(row.aimd_floor_latched_count),
      min_aimd_target_rps: minAimdTargetRps
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`cookie_pool_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}

export async function collectWakeShieldState(sql, { utcDate, triggerOrigin = 'manual', nowMs = Date.now(), warnings = [] } = {}) {
  const base = { armed: false, last_fired_utc_date: null, last_fired_at: null, consecutive_misses: 0, last_miss_utc_date: null };
  if (typeof sql !== 'function') return base;
  const effNowMs = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
  const nowIso = new Date(effNowMs).toISOString();
  try {
    const rows = await sql`
      SELECT payload FROM public.trends_cache
      WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = 'US'
        AND filter_key = ${WAKE_SHIELD_STATE_KEY} AND expires_at > ${nowIso}::timestamptz
      LIMIT 1;
    `;
    const payload = parseJsonObject(rows?.[0]?.payload, { fallback: null });
    const armed = payload?.armed === true;
    const normDate = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 10) : null);
    const lastFiredUtcDate = normDate(payload?.last_fired_utc_date);
    const lastFiredAt = typeof payload?.last_fired_at === 'string' && payload.last_fired_at.trim() ? payload.last_fired_at.trim() : null;
    let consecutiveMisses = toNonNegInt(payload?.consecutive_misses);
    let lastMissUtcDate = normDate(payload?.last_miss_utc_date);
    const cleanOrigin = String(triggerOrigin || '').trim().toLowerCase();
    const cleanUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(utcDate || '').trim()) ? String(utcDate).trim() : nowIso.slice(0, 10);
    if (cleanOrigin === 'github_schedule' && lastMissUtcDate !== cleanUtcDate && lastFiredUtcDate !== cleanUtcDate) {
      consecutiveMisses += 1;
      lastMissUtcDate = cleanUtcDate;
      const nextPayload = {
        armed, last_fired_utc_date: lastFiredUtcDate, last_fired_at: lastFiredAt,
        consecutive_misses: consecutiveMisses, last_miss_utc_date: lastMissUtcDate
      };
      const expiresAtIso = new Date(effNowMs + WAKE_SHIELD_STATE_TTL_MS).toISOString();
      await sql`
        INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
        VALUES (${OVERNIGHT_STATE_CACHE_KIND}, 'US', ${WAKE_SHIELD_STATE_KEY}, ${jsonbParam(sql, nextPayload)}, ${expiresAtIso}::timestamptz, ${nowIso}::timestamptz)
        ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
          payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = EXCLUDED.updated_at;
      `;
    }
    return { armed, last_fired_utc_date: lastFiredUtcDate, last_fired_at: lastFiredAt, consecutive_misses: consecutiveMisses, last_miss_utc_date: lastMissUtcDate };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`wake_shield_state: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}

export async function collectDatabaseGrowthTelemetry(sql, { utcDate, githubRunId, warnings }) {
  const base = {
    db_size_bytes: 0, previous_utc_date: null, previous_db_size_bytes: null,
    db_size_delta_bytes: null, db_size_delta_pct: null, top_tables: []
  };
  if (typeof sql !== 'function') return base;
  try {
    const [sizeRows, tableRows, prevDigest] = await Promise.all([
      sql`SELECT pg_database_size(current_database())::bigint AS db_size_bytes;`,
      sql`
        SELECT c.relname::text AS table_name, pg_total_relation_size(c.oid)::bigint AS total_bytes,
               pg_relation_size(c.oid)::bigint AS table_bytes, pg_indexes_size(c.oid)::bigint AS index_bytes
        FROM pg_class c
        INNER JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        ORDER BY pg_total_relation_size(c.oid) DESC, c.relname ASC
        LIMIT 10;
      `,
      readLatestPreviousOvernightDigest(sql, { beforeUtcDate: utcDate, excludeRunId: githubRunId })
    ]);
    base.db_size_bytes = toSafeBigIntNumber(sizeRows?.[0]?.db_size_bytes);
    const prevPayload = prevDigest?.payload && typeof prevDigest.payload === 'object' ? prevDigest.payload : null;
    const prevDbObj = prevPayload?.database && typeof prevPayload.database === 'object' ? prevPayload.database : prevPayload;
    const rawPrevSize = prevDbObj?.db_size_bytes;
    const prevTableMap = new Map();
    for (const pt of Array.isArray(prevDbObj?.top_tables) ? prevDbObj.top_tables : []) {
      if (pt && typeof pt.table_name === 'string' && Number.isFinite(Number(pt.total_bytes))) {
        prevTableMap.set(pt.table_name, Math.trunc(Number(pt.total_bytes)));
      }
    }
    if (prevDigest && rawPrevSize !== undefined && rawPrevSize !== null && Number.isFinite(Number(rawPrevSize))) {
      const prevBytes = toSafeBigIntNumber(rawPrevSize);
      base.previous_utc_date = prevDigest.utc_date || null;
      base.previous_db_size_bytes = prevBytes;
      base.db_size_delta_bytes = base.db_size_bytes - prevBytes;
      base.db_size_delta_pct = prevBytes > 0 ? roundTo((base.db_size_delta_bytes / prevBytes) * 100, 2) : null;
    }
    base.top_tables = (Array.isArray(tableRows) ? tableRows : []).map((r) => {
      const tableName = String(r?.table_name || '').trim().slice(0, 128);
      const totalBytes = toSafeBigIntNumber(r?.total_bytes);
      const prevTotal = prevTableMap.has(tableName) ? prevTableMap.get(tableName) : null;
      return {
        table_name: tableName, total_bytes: totalBytes,
        table_bytes: toSafeBigIntNumber(r?.table_bytes), index_bytes: toSafeBigIntNumber(r?.index_bytes),
        delta_bytes: prevTotal !== null ? (totalBytes - prevTotal) : null
      };
    });
    return base;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`database_growth_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}
