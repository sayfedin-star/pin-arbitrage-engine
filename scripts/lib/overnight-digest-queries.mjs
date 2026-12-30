/**
 * scripts/lib/overnight-digest-queries.mjs
 *
 * Extracted Stage 8 Overnight Digest live PG16 SQL telemetry collectors (`< 330 NL`, 0 SCCs):
 *   1. Phase 1B `PidgetsDeferred` manifests & resume counter (preserving PR #50 `STAGE1P3_*` logic)
 *   2. `workspace_cookie_pool` observability health & today's daily requests (ZERO `daily_cap`)
 *   3. Phase 1A Auth-SERP coverage scoped strictly to cookie-enabled workspaces (`enabled_cookies > 0`)
 *   4. PG16 database & top-10 public base table sizes + delta vs latest prior overnight digest
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { parseJsonObject, roundTo } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import {
  OVERNIGHT_STATE_CACHE_KIND,
  readLatestPreviousOvernightDigest
} from '../../src/modules/overnight/overnight-state-store.mjs';
import { collectPhase1AAuthTelemetry } from './overnight-digest-phase1a-sql.mjs';
import { countDueVelocityPins } from './keyword-fleet-resume.mjs';

export { collectPhase1AAuthTelemetry };

const VALID_STAGE_RESULTS = new Set(['success', 'failure', 'cancelled', 'skipped']);
const WAKE_SHIELD_STATE_KEY = 'wake_shield_state';
const WAKE_SHIELD_STATE_TTL_MS = 365 * 86_400_000;

function normalizeStageResult(raw) {
  const clean = String(raw ?? '').trim().toLowerCase();
  return VALID_STAGE_RESULTS.has(clean) ? clean : 'unknown';
}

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

function extractResumePayloadRemainingDue(resumePayload, workspaceId) {
  if (!resumePayload) return 0;
  const byScope = (resumePayload.last_remaining_by_scope && typeof resumePayload.last_remaining_by_scope === 'object')
    ? resumePayload.last_remaining_by_scope : {};
  if (workspaceId !== null) {
    const prefix = `w${workspaceId}:`;
    const scopedVals = Object.entries(byScope).filter(([k]) => k.startsWith(prefix)).map(([, v]) => toNonNegInt(v));
    const fallbackTop = String(resumePayload.scope_key || '').startsWith(prefix)
      ? Math.max(toNonNegInt(resumePayload.remaining_due), toNonNegInt(resumePayload.last_remaining_due)) : 0;
    return Math.max(fallbackTop, ...scopedVals, 0);
  }
  const allScopeVals = Object.values(byScope).map((v) => toNonNegInt(v));
  return Math.max(toNonNegInt(resumePayload.remaining_due), toNonNegInt(resumePayload.last_remaining_due), ...allScopeVals, 0);
}

function parseExplicitNonNegIntOrNull(val) {
  if (val === undefined || val === null || typeof val === 'boolean') return null;
  if (typeof val === 'number') return Number.isInteger(val) && val >= 0 ? val : null;
  const trimmed = String(val).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseExplicitBoolOrNull(val) {
  if (typeof val === 'boolean') return val;
  const clean = String(val ?? '').trim().toLowerCase();
  if (clean === 'true') return true;
  if (clean === 'false') return false;
  return null;
}

export async function collectPhase1BTelemetry(sql, { utcDate, workspaceId, env, warnings }) {
  const stagePasses = [
    { result: normalizeStageResult(env?.STAGE1_RESULT), needsResume: parseExplicitBoolOrNull(env?.STAGE1_NEEDS_RESUME), remDue: parseExplicitNonNegIntOrNull(env?.STAGE1_REMAINING_DUE) },
    { result: normalizeStageResult(env?.STAGE1A_P2_RESULT), needsResume: parseExplicitBoolOrNull(env?.STAGE1A_P2_NEEDS_RESUME), remDue: parseExplicitNonNegIntOrNull(env?.STAGE1A_P2_REMAINING_DUE) },
    { result: normalizeStageResult(env?.STAGE1A_P3_RESULT), needsResume: parseExplicitBoolOrNull(env?.STAGE1A_P3_NEEDS_RESUME), remDue: parseExplicitNonNegIntOrNull(env?.STAGE1A_P3_REMAINING_DUE) },
    { result: normalizeStageResult(env?.STAGE1P2_RESULT), needsResume: parseExplicitBoolOrNull(env?.STAGE1P2_NEEDS_RESUME), remDue: parseExplicitNonNegIntOrNull(env?.STAGE1P2_REMAINING_DUE) },
    { result: normalizeStageResult(env?.STAGE1P3_RESULT), needsResume: parseExplicitBoolOrNull(env?.STAGE1P3_NEEDS_RESUME), remDue: parseExplicitNonNegIntOrNull(env?.STAGE1P3_REMAINING_DUE) }
  ];
  const executedPasses = stagePasses.filter((p) => p.result === 'success' || p.result === 'failure');
  const preflightFailed = normalizeStageResult(env?.STAGE0_RESULT) === 'failure';
  const stage1Ran = !preflightFailed && stagePasses[0].result !== 'skipped' && executedPasses.length > 0;
  const terminalPass = executedPasses.length > 0 ? executedPasses[executedPasses.length - 1] : null;
  const terminalNeedsResumeExplicit = terminalPass ? terminalPass.needsResume : null;
  const terminalNeedsResume = terminalNeedsResumeExplicit === true;
  const terminalEnvRemainingDue = [...executedPasses].reverse().find((p) => p.remDue !== null)?.remDue ?? stagePasses[0].remDue;
  const terminalPassResult = terminalPass ? terminalPass.result : stagePasses[0].result;
  const expectedPassCount = Math.max(1, executedPasses.length);
  const anyResumePassRan = stagePasses.slice(1).some((p) => p.result === 'success' || p.result === 'failure');
  const anyResumePassCancelled = stagePasses.slice(1).some((p) => p.result === 'cancelled');
  const terminalResumePassConfirmedZero = Boolean(
    anyResumePassRan && !anyResumePassCancelled && terminalPassResult === 'success' && terminalNeedsResumeExplicit === false && terminalEnvRemainingDue === 0
  );

  const base = {
    manifest_count: 0, latest_transient_deferred: 0, total_transient_deferred: 0,
    recovered_transient_deferred: 0, remaining_due: terminalEnvRemainingDue ?? 0,
    soft_wall_clock_hit: false, pidgets_deferred: 0,
    latest_stamped_stubs: 0, total_stamped_stubs: 0,
    latest_same_day_attempt_skipped: 0, total_same_day_attempt_skipped: 0,
    stage1_needs_resume: stagePasses[0].needsResume === true,
    stage1a_p2_needs_resume: stagePasses[1].needsResume === true,
    stage1a_p3_needs_resume: stagePasses[2].needsResume === true,
    stage1p2_needs_resume: stagePasses[3].needsResume === true,
    stage1p3_needs_resume: stagePasses[4].needsResume === true,
    terminal_needs_resume: terminalNeedsResume
  };
  if (typeof sql !== 'function') {
    base.pidgets_deferred = toNonNegInt(env?.STAGE1_PIDGETS_DEFERRED);
    return base;
  }
  try {
    const resumeKey = `daily_pulse_resume_count:${utcDate}`;
    const expectedScopeKey = workspaceId !== null ? `w${workspaceId}:global` : 'wall:global';
    const keySuffixPattern = `%:${utcDate}`;
    const keyInfixPattern = `%:${utcDate}:%`;
    const rows = await sql`
      (
        SELECT cache_kind, filter_key, payload, updated_at
        FROM public.trends_cache
        WHERE country = 'GL' AND expires_at > NOW()
          AND cache_kind = 'daily_pulse_manifest'
          AND (NULLIF(BTRIM(COALESCE(payload->>'trigger_source', '')), '') IS NULL
               OR LOWER(BTRIM(COALESCE(payload->>'trigger_source', ''))) = 'overnight')
          AND (NULLIF(BTRIM(COALESCE(payload->>'scope_key', '')), '') IS NULL
               OR BTRIM(COALESCE(payload->>'scope_key', '')) = ${expectedScopeKey})
          AND (
            CASE WHEN ${workspaceId}::int IS NULL
              THEN NULLIF(BTRIM(COALESCE(payload->>'workspace_id', '')), '') IS NULL
              ELSE BTRIM(COALESCE(payload->>'workspace_id', '')) = (${workspaceId}::int)::text
            END
          )
          AND (
            NULLIF(BTRIM(COALESCE(payload->>'target_utc_date', '')), '') = ${utcDate}
            OR (
              NULLIF(BTRIM(COALESCE(payload->>'target_utc_date', '')), '') IS NULL
              AND (filter_key LIKE ${keySuffixPattern} OR filter_key LIKE ${keyInfixPattern}
                   OR (updated_at AT TIME ZONE 'UTC')::date = ${utcDate}::date)
            )
          )
        ORDER BY updated_at DESC LIMIT 25
      )
      UNION ALL
      (
        SELECT cache_kind, filter_key, payload, updated_at
        FROM public.trends_cache
        WHERE country = 'GL' AND expires_at > NOW()
          AND cache_kind = 'daily_pulse_resume_count' AND filter_key = ${resumeKey}
        LIMIT 1
      );
    `;
    const manifests = [];
    let resumePayload = null;
    for (const row of Array.isArray(rows) ? rows : []) {
      const payload = parseJsonObject(row?.payload, { fallback: null });
      if (!payload) continue;
      if (row.cache_kind === 'daily_pulse_manifest') {
        const pTargetDate = String(payload.target_utc_date || '').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(pTargetDate) && pTargetDate !== utcDate) continue;
        const pTrigger = payload.trigger_source !== undefined && payload.trigger_source !== null
          ? String(payload.trigger_source).trim().toLowerCase() : '';
        if (pTrigger && pTrigger !== 'overnight') continue;
        const pScope = payload.scope_key !== undefined && payload.scope_key !== null
          ? String(payload.scope_key).trim() : '';
        if (pScope && pScope !== expectedScopeKey) continue;
        const rawWid = payload.workspace_id !== null && payload.workspace_id !== undefined ? String(payload.workspace_id).trim() : '';
        const pWid = rawWid !== '' ? Number(rawWid) : null;
        if (pWid !== workspaceId) continue;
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
      base.latest_stamped_stubs = toNonNegInt(manifests[0]?.stamped_stub_count);
      base.total_stamped_stubs = manifests.reduce((sum, m) => sum + toNonNegInt(m?.stamped_stub_count), 0);
      base.latest_same_day_attempt_skipped = toNonNegInt(manifests[0]?.same_day_attempt_skipped_count);
      base.total_same_day_attempt_skipped = manifests.reduce((sum, m) => sum + toNonNegInt(m?.same_day_attempt_skipped_count), 0);
    }
    if (terminalEnvRemainingDue !== null) {
      base.remaining_due = terminalEnvRemainingDue;
    } else if (stage1Ran) {
      try {
        base.remaining_due = toNonNegInt(await countDueVelocityPins(sql, { todayUtcIso: utcDate, workspaceId }));
      } catch (liveErr) {
        if (isFatalPgSqlError(liveErr)) throw liveErr;
        warnings.push(`phase1b_live_remaining_due: ${redactSecrets(liveErr?.message || String(liveErr)).slice(0, 180)}`);
        if (resumePayload) base.remaining_due = extractResumePayloadRemainingDue(resumePayload, workspaceId);
      }
    } else if (resumePayload) {
      base.remaining_due = extractResumePayloadRemainingDue(resumePayload, workspaceId);
    }
    const terminalManifestHasOwnDeferrals = manifests.length >= expectedPassCount && base.latest_transient_deferred > 0;
    const effectiveLatestDeferred = (terminalResumePassConfirmedZero && !terminalManifestHasOwnDeferrals)
      ? 0
      : base.latest_transient_deferred;
    const envExplicit = toNonNegInt(env?.STAGE1_PIDGETS_DEFERRED);
    base.pidgets_deferred = Math.max(effectiveLatestDeferred, envExplicit);
    base.recovered_transient_deferred = (
      base.pidgets_deferred === 0 && !base.terminal_needs_resume && base.total_transient_deferred > 0
    ) ? base.total_transient_deferred : 0;
    return base;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`phase1b_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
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

export async function collectPhase1BStampedStubTelemetry(sql, { utcDate, workspaceId, warnings }) {
  const base = { stamped_stubs_today: 0 };
  if (typeof sql !== 'function') return base;
  try {
    const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
    const wsFilterSql = workspaceId !== null
      ? sql`AND (
          EXISTS (SELECT 1 FROM public.keyword_serp_positions ksp WHERE ksp.workspace_id = ${workspaceId}::int AND ksp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.campaign_tracked_pins ctp WHERE ctp.workspace_id = ${workspaceId}::int AND ctp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.workspace_watchlist ww WHERE ww.workspace_id = ${workspaceId}::int AND ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.workspace_newborn_pins wnp WHERE wnp.workspace_id = ${workspaceId}::int AND wnp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${workspaceId}::int AND wctp.pin_id = ump.pin_id)
          OR EXISTS (
            SELECT 1 FROM public.competitor_board_pins cbp
            INNER JOIN public.competitor_profiles cp ON cp.id = cbp.competitor_id
            INNER JOIN public.workspace_watchlist ww ON ww.workspace_id = ${workspaceId}::int AND ww.entity_type = 'creator' AND ww.entity_key = cp.username
            WHERE cbp.pin_id = ump.pin_id
          )
        )`
      : sql``;
    const rows = await sql`
      SELECT COUNT(*)::int AS stamped_stubs_today
      FROM public.universal_master_pins ump
      WHERE ${livePinSql}
        AND (ump.save_count IS NULL OR ump.is_hydrated = FALSE)
        AND COALESCE(ump.metadata->>'hydration_attempted_utc', '') >= ${utcDate}
        ${wsFilterSql};
    `;
    return { stamped_stubs_today: toNonNegInt(rows?.[0]?.stamped_stubs_today) };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`phase1b_stamped_stub_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}
