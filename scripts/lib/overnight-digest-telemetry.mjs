/**
 * scripts/lib/overnight-digest-telemetry.mjs
 *
 * Stage 8 Overnight Digest live PG16 telemetry collectors (`<= 418 NL`, 0 SCCs):
 *   1. Stage 0..7 outcomes & run metadata
 *   2. Cron drift calculation (`run_started_at - scheduled_for_utc`)
 *   3. Phase 1B `PidgetsDeferred` telemetry from today's `trends_cache` manifests & resume counter
 *   4. Stage 7 Tail Drain structured status (`http_status`, `tail_stage`, `cutoff_reached`, `error_count`)
 *   5. `workspace_cookie_pool` observability health & today's daily requests (ZERO `daily_cap`)
 *   6. PG16 database & top-10 public base table sizes + delta vs latest prior overnight digest
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { parseJsonObject, roundTo, toIsoOrNull, toTimestampMs } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { readLatestPreviousOvernightDigest } from '../../src/modules/overnight/overnight-state-store.mjs';
import { parseBoolFlag, parseOptionalWorkspaceId } from './fleet-matrix.mjs';

export const STAGE_DEFINITIONS = Object.freeze([
  Object.freeze({ id: 'preflight-guard', label: 'Stage 0 - Preflight Guard', envKey: 'STAGE0_RESULT', optionalPass2: false }),
  Object.freeze({ id: 'daily-pulse', label: 'Stage 1 - Daily Pulse', envKey: 'STAGE1_RESULT', optionalPass2: false }),
  Object.freeze({ id: 'phase1b-pass2', label: 'Stage 1 (Pass 2) - Phase 1B Resume', envKey: 'STAGE1P2_RESULT', optionalPass2: true }),
  Object.freeze({ id: 'phase1b-pass3', label: 'Stage 1 (Pass 3) - Phase 1B Final Resume', envKey: 'STAGE1P3_RESULT', optionalPass2: true }),
  Object.freeze({ id: 'creator-sync', label: 'Stage 2 - Creator Sync', envKey: 'STAGE2_RESULT', enabledEnvKey: 'STAGE2_ENABLED', optionalPass2: false }),
  Object.freeze({ id: 'taxonomy-harvester', label: 'Stage 3 - Taxonomy Harvester', envKey: 'STAGE3_RESULT', enabledEnvKey: 'STAGE3_ENABLED', optionalPass2: false }),
  Object.freeze({ id: 'taxonomy-harvester-pass2', label: 'Stage 3 (Pass 2) - Taxonomy Resume', envKey: 'STAGE3P2_RESULT', enabledEnvKey: 'STAGE3_ENABLED', optionalPass2: true }),
  Object.freeze({ id: 'creator-profile-metrics', label: 'Stage 4 - Creator Profile Metrics', envKey: 'STAGE4_RESULT', enabledEnvKey: 'STAGE4_ENABLED', optionalPass2: false }),
  Object.freeze({ id: 'domain-intelligence', label: 'Stage 5 - Domain Intelligence', envKey: 'STAGE5_RESULT', enabledEnvKey: 'STAGE5_ENABLED', optionalPass2: false }),
  Object.freeze({ id: 'maintenance-retention', label: 'Stage 6 - Maintenance & Retention', envKey: 'STAGE6_RESULT', optionalPass2: false }),
  Object.freeze({ id: 'kickoff-tail', label: 'Stage 7 - Kickoff Overnight Tail', envKey: 'STAGE7_RESULT', optionalPass2: false })
]);

const VALID_STAGE_RESULTS = new Set(['success', 'failure', 'cancelled', 'skipped']);

function normalizeStageResult(raw) {
  const clean = String(raw ?? '').trim().toLowerCase();
  return VALID_STAGE_RESULTS.has(clean) ? clean : 'unknown';
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function toSafeBigIntNumber(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return 'n/a';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs < 1024) return `${sign}${Math.trunc(abs)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let val = abs / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${sign}${val.toFixed(val >= 100 ? 1 : 2)} ${units[idx]}`;
}

function collectStageOutcomes(env) {
  return STAGE_DEFINITIONS.map((def) => ({
    id: def.id,
    label: def.label,
    result: normalizeStageResult(env?.[def.envKey]),
    optional_pass2: def.optionalPass2,
    disabled_by_setting: Boolean(def.enabledEnvKey && env?.[def.enabledEnvKey] === 'false')
  }));
}

function collectCronDrift(env, nowMs) {
  const triggerOrigin = String(env?.PREFLIGHT_TRIGGER_ORIGIN || 'manual').trim().toLowerCase() || 'manual';
  const runStartedAt = toIsoOrNull(env?.PREFLIGHT_RUN_STARTED_AT) || new Date(nowMs).toISOString();
  const scheduledForUtc = toIsoOrNull(env?.PREFLIGHT_SCHEDULED_FOR_UTC) || '';
  const runMs = toTimestampMs(runStartedAt);
  const schedMs = scheduledForUtc ? toTimestampMs(scheduledForUtc) : Number.NaN;
  const driftMinutes = (Number.isFinite(runMs) && Number.isFinite(schedMs))
    ? roundTo((runMs - schedMs) / 60_000, 1)
    : null;
  return {
    trigger_origin: triggerOrigin,
    scheduled_for_utc: scheduledForUtc,
    run_started_at: runStartedAt,
    drift_minutes: driftMinutes
  };
}

function collectStage7Status(env) {
  const result = normalizeStageResult(env?.STAGE7_RESULT);
  const httpStatus = toNonNegInt(env?.STAGE7_HTTP_STATUS);
  const tailStage = redactSecrets(String(env?.STAGE7_TAIL_STAGE || ''))
    .replace(/[\r\n\0]+/g, ' ')
    .trim()
    .slice(0, 64);
  const cutoffReached = parseBoolFlag(env?.STAGE7_CUTOFF_REACHED, false) || tailStage === 'cutoff_reached';
  const dispatchedCount = toNonNegInt(env?.STAGE7_DISPATCHED_COUNT);
  const errorCount = toNonNegInt(env?.STAGE7_ERROR_COUNT);
  const outcomeOk = parseBoolFlag(env?.STAGE7_OUTCOME_OK, result !== 'failure' && errorCount === 0);
  return {
    result,
    http_status: httpStatus,
    tail_stage: tailStage,
    cutoff_reached: cutoffReached,
    dispatched_count: dispatchedCount,
    error_count: errorCount,
    outcome_ok: outcomeOk
  };
}

function parseExplicitNonNegIntOrNull(val) {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

async function collectPhase1BTelemetry(sql, { utcDate, workspaceId, env, warnings }) {
  const s1Result = normalizeStageResult(env?.STAGE1_RESULT);
  const s1p2Result = normalizeStageResult(env?.STAGE1P2_RESULT);
  const s1p3Result = normalizeStageResult(env?.STAGE1P3_RESULT);
  const stage1NeedsResume = parseBoolFlag(env?.STAGE1_NEEDS_RESUME, false);
  const stage1p2NeedsResume = parseBoolFlag(env?.STAGE1P2_NEEDS_RESUME, false);
  const stage1p3NeedsResume = parseBoolFlag(env?.STAGE1P3_NEEDS_RESUME, false);
  const s1p3Ran = s1p3Result === 'success' || s1p3Result === 'failure';
  const s1p2Ran = s1p2Result === 'success' || s1p2Result === 'failure';
  const s1Ran = s1Result === 'success' || s1Result === 'failure';
  const terminalNeedsResume = s1p3Ran
    ? stage1p3NeedsResume
    : (s1p2Ran ? stage1p2NeedsResume : (s1Ran ? stage1NeedsResume : false));
  const terminalEnvRemainingDue = s1p3Ran
    ? parseExplicitNonNegIntOrNull(env?.STAGE1P3_REMAINING_DUE)
    : (s1p2Ran
      ? parseExplicitNonNegIntOrNull(env?.STAGE1P2_REMAINING_DUE)
      : parseExplicitNonNegIntOrNull(env?.STAGE1_REMAINING_DUE));

  const base = {
    manifest_count: 0,
    latest_transient_deferred: 0,
    total_transient_deferred: 0,
    recovered_transient_deferred: 0,
    remaining_due: terminalEnvRemainingDue ?? 0,
    soft_wall_clock_hit: false,
    pidgets_deferred: 0,
    stage1_needs_resume: stage1NeedsResume,
    stage1p2_needs_resume: stage1p2NeedsResume,
    stage1p3_needs_resume: stage1p3NeedsResume,
    terminal_needs_resume: terminalNeedsResume
  };
  if (typeof sql !== 'function') {
    const envExplicit = toNonNegInt(env?.STAGE1_PIDGETS_DEFERRED);
    base.pidgets_deferred = Math.max(base.remaining_due, envExplicit);
    return base;
  }
  try {
    const resumeKey = `daily_pulse_resume_count:${utcDate}`;
    const rows = await sql`
      SELECT cache_kind, filter_key, payload, updated_at
      FROM public.trends_cache
      WHERE country = 'GL'
        AND (
          (cache_kind = 'daily_pulse_manifest' AND (updated_at AT TIME ZONE 'UTC')::date = ${utcDate}::date)
          OR (cache_kind = 'daily_pulse_resume_count' AND filter_key = ${resumeKey})
        )
      ORDER BY updated_at DESC
      LIMIT 25;
    `;
    const manifests = [];
    let resumePayload = null;
    for (const row of Array.isArray(rows) ? rows : []) {
      const payload = parseJsonObject(row?.payload, { fallback: null });
      if (!payload) continue;
      if (row.cache_kind === 'daily_pulse_manifest') {
        const pWid = payload.workspace_id !== null && payload.workspace_id !== undefined ? Number(payload.workspace_id) : null;
        if (workspaceId !== null && pWid !== null && pWid !== workspaceId) continue;
        manifests.push(payload);
      } else if (row.cache_kind === 'daily_pulse_resume_count' && !resumePayload) {
        resumePayload = payload;
      }
    }
    base.manifest_count = manifests.length;
    if (manifests.length > 0) {
      base.latest_transient_deferred = toNonNegInt(manifests[0]?.transient_deferred_count);
      base.soft_wall_clock_hit = Boolean(manifests[0]?.soft_wall_clock_hit === true);
      base.total_transient_deferred = manifests.reduce((sum, m) => sum + toNonNegInt(m?.transient_deferred_count), 0);
    }
    if (terminalEnvRemainingDue !== null) {
      base.remaining_due = terminalEnvRemainingDue;
    } else if (resumePayload) {
      const byScope = (resumePayload.last_remaining_by_scope && typeof resumePayload.last_remaining_by_scope === 'object')
        ? resumePayload.last_remaining_by_scope
        : {};
      if (workspaceId !== null) {
        const prefix = `w${workspaceId}:`;
        const scopedVals = Object.entries(byScope)
          .filter(([k]) => k.startsWith(prefix))
          .map(([, v]) => toNonNegInt(v));
        const fallbackTop = String(resumePayload.scope_key || '').startsWith(prefix)
          ? Math.max(toNonNegInt(resumePayload.remaining_due), toNonNegInt(resumePayload.last_remaining_due))
          : 0;
        base.remaining_due = Math.max(fallbackTop, ...scopedVals, 0);
      } else {
        const allScopeVals = Object.values(byScope).map((v) => toNonNegInt(v));
        base.remaining_due = Math.max(
          toNonNegInt(resumePayload.remaining_due),
          toNonNegInt(resumePayload.last_remaining_due),
          ...allScopeVals,
          0
        );
      }
    }
    const envExplicit = toNonNegInt(env?.STAGE1_PIDGETS_DEFERRED);
    base.pidgets_deferred = Math.max(base.latest_transient_deferred, base.remaining_due, envExplicit);
    base.recovered_transient_deferred = (
      base.pidgets_deferred === 0 && !base.terminal_needs_resume && base.total_transient_deferred > 0
    )
      ? base.total_transient_deferred
      : 0;
    return base;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`phase1b_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}

async function collectCookiePoolTelemetry(sql, { utcDate, workspaceId, warnings }) {
  const base = {
    total_cookies: 0,
    enabled_cookies: 0,
    healthy_count: 0,
    cooldown_count: 0,
    expired_count: 0,
    total_daily_requests: 0,
    max_cookie_daily_requests: 0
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
          WHERE is_enabled = TRUE
            AND auth_cooldown_until IS NOT NULL
            AND auth_cooldown_until > NOW()
        )::int AS cooldown_count,
        COUNT(*) FILTER (
          WHERE cookie_health IN ('expired', 'decrypt_failed')
        )::int AS expired_count,
        COALESCE(SUM(
          CASE WHEN auth_daily_date = ${utcDate}::date THEN GREATEST(0, COALESCE(auth_daily_requests, 0)) ELSE 0 END
        ), 0)::bigint AS total_daily_requests,
        COALESCE(MAX(
          CASE WHEN auth_daily_date = ${utcDate}::date THEN GREATEST(0, COALESCE(auth_daily_requests, 0)) ELSE 0 END
        ), 0)::int AS max_cookie_daily_requests
      FROM public.workspace_cookie_pool
      WHERE (${workspaceId}::int IS NULL OR workspace_id = ${workspaceId}::int);
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return base;
    return {
      total_cookies: toNonNegInt(row.total_cookies),
      enabled_cookies: toNonNegInt(row.enabled_cookies),
      healthy_count: toNonNegInt(row.healthy_count),
      cooldown_count: toNonNegInt(row.cooldown_count),
      expired_count: toNonNegInt(row.expired_count),
      total_daily_requests: toSafeBigIntNumber(row.total_daily_requests),
      max_cookie_daily_requests: toNonNegInt(row.max_cookie_daily_requests)
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`cookie_pool_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}

async function collectDatabaseGrowthTelemetry(sql, { utcDate, githubRunId, warnings }) {
  const base = {
    db_size_bytes: 0,
    previous_utc_date: null,
    previous_db_size_bytes: null,
    db_size_delta_bytes: null,
    db_size_delta_pct: null,
    top_tables: []
  };
  if (typeof sql !== 'function') return base;
  try {
    const [sizeRows, tableRows, prevDigest] = await Promise.all([
      sql`SELECT pg_database_size(current_database())::bigint AS db_size_bytes;`,
      sql`
        SELECT
          c.relname::text AS table_name,
          pg_total_relation_size(c.oid)::bigint AS total_bytes,
          pg_relation_size(c.oid)::bigint AS table_bytes,
          pg_indexes_size(c.oid)::bigint AS index_bytes
        FROM pg_class c
        INNER JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p')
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
      base.db_size_delta_pct = prevBytes > 0
        ? roundTo((base.db_size_delta_bytes / prevBytes) * 100, 2)
        : null;
    }

    base.top_tables = (Array.isArray(tableRows) ? tableRows : []).map((r) => {
      const tableName = String(r?.table_name || '').trim().slice(0, 128);
      const totalBytes = toSafeBigIntNumber(r?.total_bytes);
      const prevTotal = prevTableMap.has(tableName) ? prevTableMap.get(tableName) : null;
      return {
        table_name: tableName,
        total_bytes: totalBytes,
        table_bytes: toSafeBigIntNumber(r?.table_bytes),
        index_bytes: toSafeBigIntNumber(r?.index_bytes),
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

export async function collectOvernightDigestTelemetry(sql, {
  env = process.env,
  utcDate = null,
  workspaceId = undefined,
  githubRunId = null,
  nowMs = Date.now()
} = {}) {
  const safeNowMs = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
  const resolvedUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(utcDate || env?.PREFLIGHT_UTC_DATE || '').trim())
    ? String(utcDate || env?.PREFLIGHT_UTC_DATE).trim()
    : new Date(safeNowMs).toISOString().slice(0, 10);
  const resolvedWid = workspaceId !== undefined ? workspaceId : parseOptionalWorkspaceId(env?.WORKSPACE_ID);
  const resolvedRunId = String(githubRunId ?? env?.GITHUB_RUN_ID ?? '').trim() || null;
  const serverUrl = String(env?.GITHUB_SERVER_URL || 'https://github.com').trim().replace(/\/+$/, '');
  const repo = String(env?.GITHUB_REPOSITORY || '').trim();
  const runUrl = (repo && resolvedRunId) ? `${serverUrl}/${repo}/actions/runs/${resolvedRunId}` : '';

  const telemetryWarnings = [];
  const stages = collectStageOutcomes(env);
  const cronDrift = collectCronDrift(env, safeNowMs);
  const stage7 = collectStage7Status(env);
  const [phase1b, cookiePool, database] = await Promise.all([
    collectPhase1BTelemetry(sql, { utcDate: resolvedUtcDate, workspaceId: resolvedWid, env, warnings: telemetryWarnings }),
    collectCookiePoolTelemetry(sql, { utcDate: resolvedUtcDate, workspaceId: resolvedWid, warnings: telemetryWarnings }),
    collectDatabaseGrowthTelemetry(sql, { utcDate: resolvedUtcDate, githubRunId: resolvedRunId, warnings: telemetryWarnings })
  ]);

  return {
    utc_date: resolvedUtcDate,
    generated_at: new Date(safeNowMs).toISOString(),
    github_run_id: resolvedRunId,
    run_url: runUrl,
    trigger_origin: cronDrift.trigger_origin,
    workspace_id: resolvedWid,
    workspace_scope: resolvedWid !== null ? String(resolvedWid) : 'all',
    stages,
    cron_drift: cronDrift,
    phase1b,
    stage7,
    cookie_pool: cookiePool,
    database,
    telemetry_warnings: telemetryWarnings
  };
}
