#!/usr/bin/env node

/**
 * scripts/overnight-digest.mjs
 *
 * Stage 8 Unified Overnight Digest, Anomaly Evaluator, Audit Persistence, Heartbeat Cleanup & Webhook (`< 330 NL`):
 * - Always clears the active `overnight_active_stage` heartbeat (`clearOvernightStageHeartbeat`)
 *   and marks the same-UTC-day run guard completed (`markOvernightDailyRunCompleted`) inside
 *   `finally` so stale heartbeats NEVER outlive the run (including on upstream failure/cancel).
 * - Evaluates anomalies (stages, cron drift, Wake-Shield rescue, Phase 1B deferrals, Phase 1A Auth-SERP
 *   degradation gated strictly on cookie-enabled workspaces, Stage 7, cookie pool, PG16 DB growth),
 *   persists automated `digest:<date>` vs isolated manual `digest_manual:<date>:<id>`, appends Markdown
 *   to `$GITHUB_STEP_SUMMARY`, and dispatches the SSRF-hardened anomaly webhook when `anomalies.length > 0`.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isFatalPgSqlError } from '../src/db/retry.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import {
  clearOvernightStageHeartbeat,
  markOvernightDailyRunCompleted,
  writeOvernightDigestRow
} from '../src/modules/overnight/overnight-state-store.mjs';
import { clampInt } from './lib/fleet-matrix.mjs';
import { runFleetLifecycle, writeGitHubOutput, appendStepSummary } from './lib/fleet-runner.mjs';
import { STAGE_DEFINITIONS, formatBytes, collectOvernightDigestTelemetry } from './lib/overnight-digest-telemetry.mjs';
import {
  validateAlertWebhookUrl, buildAnomalyWebhookPayload,
  dispatchOvernightAnomalyWebhook, renderOvernightDigestMarkdown
} from './lib/overnight-digest-helpers.mjs';

export const DEFAULT_CRON_DRIFT_WARN_MINUTES = 60;
export const DEFAULT_COOKIE_DAILY_WARN_THRESHOLD = 4000;
export const DEFAULT_DB_GROWTH_WARN_PCT = 20;
export const DEFAULT_DB_GROWTH_WARN_BYTES = 50 * 1024 * 1024;
export const DEFAULT_PHASE1A_AUTH_DEGRADED_RATIO = 0.25;
export const DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_COUNT = 10;
export const DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_MIN_RATIO = 0.95;
export const DEFAULT_PHASE1B_REMAINING_DUE_CRITICAL_THRESHOLD = 25;
const ACTIVE_STAGE7_TAIL_STAGES = new Set(['newborn_rehunt', 'newborn_rehunt_active']);

export {
  STAGE_DEFINITIONS, formatBytes, collectOvernightDigestTelemetry,
  validateAlertWebhookUrl, buildAnomalyWebhookPayload,
  dispatchOvernightAnomalyWebhook, renderOvernightDigestMarkdown
};

export function shouldFailClosedOvernightDigest(digest) {
  return Boolean(digest && digest.severity === 'critical');
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function calcPhase1ADegradation(obj) {
  const crawled = Number(obj?.crawled_keywords_today || 0);
  if (crawled <= 0) return { crawled: 0, clean: 0, degraded: 0, ratio: 0 };
  const clean = Math.min(crawled, Math.max(0, Number(obj?.clean_auth_keywords_today || 0)));
  const explicitDegraded = obj?.degraded_keywords_today !== undefined && obj?.degraded_keywords_today !== null
    ? Number(obj.degraded_keywords_today)
    : Math.max(crawled - clean, Number(obj?.soft_blocked_today || 0), Number(obj?.partial_today || 0), Number(obj?.missing_auth_today || 0));
  const degraded = Math.min(crawled, Math.max(0, explicitDegraded));
  return { crawled, clean, degraded, ratio: degraded / crawled };
}

export function evaluateOvernightAnomalies(telemetry, { env = process.env } = {}) {
  const cronDriftWarnMinutes = clampInt(env?.OVERNIGHT_CRON_DRIFT_WARN_MINUTES, DEFAULT_CRON_DRIFT_WARN_MINUTES, 1, 1440);
  const cookieDailyWarnThreshold = clampInt(env?.OVERNIGHT_COOKIE_DAILY_WARN_THRESHOLD, DEFAULT_COOKIE_DAILY_WARN_THRESHOLD, 100, 1_000_000);
  const dbGrowthWarnPct = clampInt(env?.OVERNIGHT_DB_GROWTH_WARN_PCT, DEFAULT_DB_GROWTH_WARN_PCT, 1, 500);
  const dbGrowthWarnBytes = clampInt(env?.OVERNIGHT_DB_GROWTH_WARN_BYTES, DEFAULT_DB_GROWTH_WARN_BYTES, 1024 * 1024, 100 * 1024 * 1024 * 1024);

  const anomalies = [];
  const stages = Array.isArray(telemetry?.stages) ? telemetry.stages : [];
  const preflightFailed = stages.find((s) => s.id === 'preflight-guard')?.result === 'failure';
  const anyStageCancelled = stages.some((s) => s.result === 'cancelled');

  const p1b = telemetry?.phase1b || {};
  const [pidgetsDeferredCount, remainingDueCount, terminalNeedsResume] = [toNonNegInt(p1b.pidgets_deferred), toNonNegInt(p1b.remaining_due), p1b.terminal_needs_resume === true];
  const pass3Succeeded = stages.some((s) => s.id === 'phase1b-pass3' && s.result === 'success');
  const pass2RecoveredByPass3 = pass3Succeeded && pidgetsDeferredCount === 0 && !terminalNeedsResume;

  for (const st of stages) {
    if (st.id === 'kickoff-tail') continue;
    if (st.result === 'failure') {
      if (st.id === 'phase1b-pass2' && pass2RecoveredByPass3) {
        anomalies.push({
          code: 'stage_recovered', severity: 'warning', stage: st.id, recovered_by: 'phase1b-pass3',
          message: `${st.label} failed but was recovered by Stage 1 (Pass 3) - Phase 1B Final Resume`
        });
      } else {
        anomalies.push({ code: 'stage_failure', severity: 'critical', stage: st.id, message: `${st.label} failed` });
      }
    } else if (st.result === 'cancelled') {
      anomalies.push({ code: 'stage_cancelled', severity: 'warning', stage: st.id, message: `${st.label} was cancelled` });
    }
  }

  const cd = telemetry?.cron_drift || {};
  const triggerOrigin = String(telemetry?.trigger_origin || cd.trigger_origin || 'manual').trim().toLowerCase();
  const wsState = telemetry?.wake_shield_state || {};
  const wsArmed = wsState.armed === true;
  const wsConsecutiveMisses = toNonNegInt(wsState.consecutive_misses);
  if (triggerOrigin === 'github_schedule') {
    const wsSeverity = (wsArmed && wsConsecutiveMisses >= 2) ? 'critical' : 'warning';
    anomalies.push({
      code: 'wake_shield_missed_rescue', severity: wsSeverity, trigger_origin: triggerOrigin,
      armed: wsArmed, consecutive_misses: wsConsecutiveMisses,
      message: wsSeverity === 'critical'
        ? `Wake-Shield 01:17 UTC cron missed ${wsConsecutiveMisses} consecutive night(s) (armed=true); rescued by GitHub backup schedule (03:17 UTC)`
        : 'Overnight train was rescued by GitHub backup schedule (03:17 UTC) after Wake-Shield 01:17 UTC cron missed'
    });
  }
  if (cd.scheduled_for_utc && typeof cd.drift_minutes === 'number' && cd.drift_minutes > cronDriftWarnMinutes) {
    anomalies.push({
      code: 'cron_drift_high', severity: 'warning', drift_minutes: cd.drift_minutes, threshold_minutes: cronDriftWarnMinutes,
      message: `Cron start drifted +${cd.drift_minutes}m past ${cd.scheduled_for_utc} (threshold > ${cronDriftWarnMinutes}m)`
    });
  }

  const softWallClockHit = p1b.soft_wall_clock_hit === true;
  const totalTransientDeferred = toNonNegInt(p1b.total_transient_deferred);
  if (pidgetsDeferredCount > 0 || terminalNeedsResume) {
    anomalies.push({
      code: 'pidgets_deferred', severity: 'critical',
      pidgets_deferred: pidgetsDeferredCount,
      latest_transient_deferred: Number(p1b.latest_transient_deferred || 0),
      remaining_due: remainingDueCount,
      terminal_needs_resume: terminalNeedsResume,
      message: `Phase 1B ended with unresolved Pidgets deferrals (${pidgetsDeferredCount} deferred pin(s), remaining_due=${remainingDueCount}${terminalNeedsResume ? ', terminal needs_resume=true' : ''})`
    });
  } else if (
    remainingDueCount > 0 &&
    (softWallClockHit || totalTransientDeferred > 0 || remainingDueCount > DEFAULT_PHASE1B_REMAINING_DUE_CRITICAL_THRESHOLD)
  ) {
    const remSeverity = remainingDueCount > DEFAULT_PHASE1B_REMAINING_DUE_CRITICAL_THRESHOLD ? 'critical' : 'warning';
    anomalies.push({
      code: 'phase1b_remaining_due', severity: remSeverity,
      remaining_due: remainingDueCount, pidgets_deferred: 0,
      soft_wall_clock_hit: softWallClockHit, total_transient_deferred: totalTransientDeferred, terminal_needs_resume: false,
      message: `Phase 1B ended with ${remainingDueCount} non-deferred residual due pin(s) (0 Pidgets deferrals; critical threshold > ${DEFAULT_PHASE1B_REMAINING_DUE_CRITICAL_THRESHOLD})`
    });
  }

  const s7 = telemetry?.stage7 || {};
  if (s7.result === 'cancelled') anomalies.push({ code: 'stage_cancelled', severity: 'warning', stage: 'kickoff-tail', message: 'Stage 7 - Kickoff Overnight Tail was cancelled' });
  const s7Expected = !preflightFailed && !anyStageCancelled && s7.result !== 'cancelled' && s7.result !== 'skipped';
  if ((s7Expected && (s7.result === 'failure' || s7.outcome_ok === false)) || Number(s7.error_count || 0) > 0) {
    anomalies.push({
      code: 'stage7_error', severity: 'critical', result: s7.result, http_status: Number(s7.http_status || 0),
      tail_stage: s7.tail_stage || '', error_count: Number(s7.error_count || 0),
      message: `Stage 7 Tail Drain error (result=${s7.result}, http=${s7.http_status || 0}, errors=${s7.error_count || 0})`
    });
  } else if (s7Expected && s7.tail_stage === 'yielded_to_next_night') {
    anomalies.push({
      code: 'stage7_yielded', severity: 'warning', result: s7.result, http_status: Number(s7.http_status || 0),
      tail_stage: s7.tail_stage, message: 'Stage 7 Tail Drain yielded to an active overnight stage heartbeat (dispatched=0)'
    });
  }

  const cp = telemetry?.cookie_pool || {};
  if (Number(cp.total_cookies || 0) > 0 && Number(cp.healthy_count || 0) === 0) {
    anomalies.push({
      code: 'zero_healthy_cookies', severity: 'critical', total_cookies: Number(cp.total_cookies),
      cooldown_count: Number(cp.cooldown_count || 0), expired_count: Number(cp.expired_count || 0),
      message: `0/${cp.total_cookies} healthy Zone-A cookies available (cooldown=${cp.cooldown_count || 0}, expired=${cp.expired_count || 0})`
    });
  }
  if (Number(cp.max_cookie_daily_requests || 0) >= cookieDailyWarnThreshold) {
    anomalies.push({
      code: 'cookie_daily_requests_high', severity: 'warning',
      max_cookie_daily_requests: Number(cp.max_cookie_daily_requests), threshold: cookieDailyWarnThreshold,
      message: `Single-cookie daily requests reached ${cp.max_cookie_daily_requests} (threshold >= ${cookieDailyWarnThreshold})`
    });
  }

  const p1a = telemetry?.phase1a_auth || {};
  const dailyPulseStage = stages.find((s) => s.id === 'daily-pulse');
  const phase1aCoverageExpected = !preflightFailed
    && !anyStageCancelled
    && dailyPulseStage?.result !== 'skipped'
    && dailyPulseStage?.result !== 'cancelled';
  if (phase1aCoverageExpected) {
    const activeTotal = toNonNegInt(p1a.active_keywords_total);
    const activeCrawled = activeTotal > 0 ? Math.min(activeTotal, toNonNegInt(p1a.active_crawled_today)) : 0;
    const uncrawledToday = activeTotal > 0
      ? (typeof p1a.uncrawled_keywords_today === 'number' && Number.isFinite(p1a.uncrawled_keywords_today)
        ? Math.min(activeTotal, toNonNegInt(p1a.uncrawled_keywords_today))
        : Math.max(0, activeTotal - activeCrawled))
      : 0;
    const coverageRatio = activeTotal > 0
      ? (typeof p1a.coverage_ratio === 'number' && Number.isFinite(p1a.coverage_ratio)
        ? Math.min(1, Math.max(0, p1a.coverage_ratio))
        : Math.round((activeCrawled / activeTotal) * 10000) / 10000)
      : 1;
    const strandedLeases = toNonNegInt(p1a.stranded_leases_count);
    if (activeTotal > 0 && uncrawledToday > 0) {
      const covSeverity = (uncrawledToday >= DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_COUNT || coverageRatio < DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_MIN_RATIO)
        ? 'critical' : 'warning';
      const covPct = Math.round(coverageRatio * 1000) / 10;
      anomalies.push({
        code: 'phase1a_incomplete_coverage', severity: covSeverity,
        active_keywords_total: activeTotal, active_crawled_today: activeCrawled,
        uncrawled_keywords_today: uncrawledToday, coverage_ratio: coverageRatio,
        stranded_leases_count: strandedLeases,
        message: `Phase 1A active keyword coverage incomplete (${activeCrawled}/${activeTotal} crawled / ${covPct}%, ${uncrawledToday} uncrawled${strandedLeases > 0 ? `, stranded_leases=${strandedLeases}` : ''})`
      });
    }
    if (strandedLeases > 0) {
      anomalies.push({
        code: 'phase1a_stranded_leases', severity: 'warning',
        stranded_leases_count: strandedLeases, active_keywords_total: activeTotal,
        message: `Phase 1A left ${strandedLeases} stranded active keyword crawl lease(s) (expired/unreleased crawl_lease_token)`
      });
    }
  }
  const aimdFloorLatchedCount = toNonNegInt(cp.aimd_floor_latched_count)
    || (cp.aimd_floor_latched_count === undefined && typeof cp.aimd_target_rps === 'number' && cp.aimd_target_rps <= 0.5 && Number(cp.backoff_strike_count ?? 0) === 0 ? 1 : 0);
  if (aimdFloorLatchedCount > 0) {
    const phase1aIncompleteFired = anomalies.some((a) => a.code === 'phase1a_incomplete_coverage');
    anomalies.push({
      code: 'cookie_aimd_floor_latched', severity: phase1aIncompleteFired ? 'critical' : 'warning',
      aimd_floor_latched_count: aimdFloorLatchedCount, min_aimd_target_rps: cp.min_aimd_target_rps ?? null,
      phase1a_incomplete_coverage: phase1aIncompleteFired,
      message: `${aimdFloorLatchedCount} healthy Zone-A cookie(s) latched at AIMD floor (aimd_target_rps <= 0.5, backoff_strike_count=0${phase1aIncompleteFired ? '; escalated to critical with phase1a_incomplete_coverage' : ''})`
    });
  }
  const hasPoolCookies = cp.enabled_cookies === undefined ? true : Number(cp.enabled_cookies || 0) > 0;
  const p1aWorkspaces = Array.isArray(p1a.workspaces)
    ? p1a.workspaces.filter((w) => Number(w?.enabled_cookies ?? p1a.enabled_cookies ?? 0) > 0)
    : [];
  const p1aCookieWsCount = Number(p1a.cookie_enabled_workspaces ?? p1aWorkspaces.length);
  const p1aEnabledCount = Number(p1a.enabled_cookies ?? (p1aCookieWsCount > 0 ? cp.enabled_cookies : 0) ?? 0);
  if (hasPoolCookies && p1aEnabledCount > 0 && p1aCookieWsCount > 0) {
    const overallP1a = calcPhase1ADegradation(p1a);
    const degradedWsIds = [];
    for (const w of p1aWorkspaces) {
      const wm = calcPhase1ADegradation(w);
      if (wm.crawled > 0 && (wm.clean === 0 || wm.ratio >= DEFAULT_PHASE1A_AUTH_DEGRADED_RATIO)) {
        degradedWsIds.push(Number(w.workspace_id));
      }
    }
    const overallDegraded = overallP1a.crawled > 0 && (overallP1a.clean === 0 || overallP1a.ratio >= DEFAULT_PHASE1A_AUTH_DEGRADED_RATIO);
    if (overallDegraded || degradedWsIds.length > 0) {
      const pct = Math.round(overallP1a.ratio * 1000) / 10;
      anomalies.push({
        code: 'phase1a_auth_degradation', severity: 'warning',
        cookie_enabled_workspaces: p1aCookieWsCount,
        crawled_keywords_today: overallP1a.crawled, clean_auth_keywords_today: overallP1a.clean,
        soft_blocked_today: Number(p1a.soft_blocked_today || 0), partial_today: Number(p1a.partial_today || 0),
        missing_auth_today: Number(p1a.missing_auth_today || 0), degraded_keywords_today: overallP1a.degraded,
        degraded_ratio: Math.round(overallP1a.ratio * 10000) / 10000, degraded_workspace_ids: degradedWsIds,
        message: `Phase 1A Auth-SERP degraded in cookie-enabled workspaces (${overallP1a.clean}/${overallP1a.crawled} clean Auth, ${overallP1a.degraded} degraded / ${pct}%, soft_blocked=${Number(p1a.soft_blocked_today || 0)}, partial=${Number(p1a.partial_today || 0)}, missing_auth=${Number(p1a.missing_auth_today || 0)}${degradedWsIds.length ? `, workspaces=[${degradedWsIds.join(',')}]` : ''})`
      });
    }
  }

  const db = telemetry?.database || {};
  if (
    db.previous_db_size_bytes !== null && Number(db.previous_db_size_bytes) > 0 &&
    typeof db.db_size_delta_pct === 'number' && typeof db.db_size_delta_bytes === 'number' &&
    db.db_size_delta_pct >= dbGrowthWarnPct && db.db_size_delta_bytes >= dbGrowthWarnBytes
  ) {
    anomalies.push({
      code: 'pg_db_size_spike', severity: 'warning',
      db_size_delta_bytes: db.db_size_delta_bytes, db_size_delta_pct: db.db_size_delta_pct,
      previous_utc_date: db.previous_utc_date,
      message: `PG16 DB grew +${formatBytes(db.db_size_delta_bytes)} (+${db.db_size_delta_pct}%) since ${db.previous_utc_date || 'previous digest'}`
    });
  }

  const severity = anomalies.some((a) => a.severity === 'critical') ? 'critical' : (anomalies.length > 0 ? 'warning' : 'ok');
  return {
    anomalies, severity,
    thresholds: {
      cron_drift_warn_minutes: cronDriftWarnMinutes,
      cookie_daily_warn_threshold: cookieDailyWarnThreshold,
      db_growth_warn_pct: dbGrowthWarnPct,
      db_growth_warn_bytes: dbGrowthWarnBytes,
      phase1a_auth_degraded_ratio: DEFAULT_PHASE1A_AUTH_DEGRADED_RATIO,
      phase1a_incomplete_critical_count: DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_COUNT,
      phase1a_incomplete_critical_min_coverage_ratio: DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_MIN_RATIO,
      phase1b_remaining_due_critical_threshold: DEFAULT_PHASE1B_REMAINING_DUE_CRITICAL_THRESHOLD
    }
  };
}

function resolveRunCompletionStatus(digest, hadFatalError, env = null) {
  const stages = (Array.isArray(digest?.stages) && digest.stages.length > 0)
    ? digest.stages
    : STAGE_DEFINITIONS.map((def) => ({ id: def.id, result: String(env?.[def.envKey] ?? '').trim().toLowerCase() }));
  const preflightStage = stages.find((s) => s.id === 'preflight-guard');
  const downstreamStages = stages.filter((s) => s.id !== 'preflight-guard');
  if (stages.some((s) => s.result === 'cancelled')) return 'cancelled';
  if (preflightStage?.result === 'failure') return 'preflight_failed';
  const hasDownstreamSuccess = downstreamStages.some((s) => s.result === 'success');
  const hasDownstreamFailure = downstreamStages.some((s) => s.result === 'failure');
  const hasKnownDownstream = downstreamStages.some((s) => s.result && s.result !== 'unknown');
  if ((hadFatalError && hasKnownDownstream || hasDownstreamFailure) && !hasDownstreamSuccess) return 'preflight_failed';
  if (hadFatalError || digest?.severity === 'critical') return 'completed_with_errors';
  if (digest?.severity === 'warning') return 'completed_with_warnings';
  return 'completed';
}

export async function runOvernightDigest({
  sql, env = process.env, nowMs = Date.now(), fetchImpl = null,
  sleepImpl = undefined, retryDelayMs = undefined, allowPrivateHosts = false, logger = console
} = {}) {
  const safeNowMs = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
  const fallbackUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(env?.PREFLIGHT_UTC_DATE || '').trim())
    ? String(env.PREFLIGHT_UTC_DATE).trim()
    : new Date(safeNowMs).toISOString().slice(0, 10);
  const fallbackRunId = String(env?.GITHUB_RUN_ID || '').trim() || null;

  let digest = null, primaryError = null, resultPayload = null, fatalCleanupErr = null;
  const cleanupResult = { heartbeat_cleared: false, run_guard_updated: false, final_status: 'completed' };

  try {
    const telemetry = await collectOvernightDigestTelemetry(sql, { env, nowMs: safeNowMs });
    const evaluation = evaluateOvernightAnomalies(telemetry, { env });
    digest = {
      ...telemetry, anomalies: evaluation.anomalies, severity: evaluation.severity,
      fail_closed: evaluation.severity === 'critical', thresholds: evaluation.thresholds,
      webhook: null, webhook_delivery_error: null
    };

    const webhookRes = await dispatchOvernightAnomalyWebhook(digest, {
      webhookUrl: env?.OVERNIGHT_ALERT_WEBHOOK_URL || '', fetchImpl,
      ...(typeof sleepImpl === 'function' ? { sleepImpl } : {}),
      ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
      allowPrivateHosts, logger
    });
    digest.webhook = webhookRes;
    digest.webhook_delivery_error = webhookRes.error || null;

    const markdown = renderOvernightDigestMarkdown(digest);
    if (env?.GITHUB_STEP_SUMMARY) appendStepSummary(markdown, env.GITHUB_STEP_SUMMARY);

    const persisted = await writeOvernightDigestRow(sql, {
      utcDate: digest.utc_date, githubRunId: digest.github_run_id,
      triggerOrigin: digest.trigger_origin, payload: digest, nowMs: safeNowMs
    });
    if (typeof sql === 'function' && !persisted) {
      throw new Error('Failed to persist Stage 8 overnight digest audit row.');
    }

    const githubOutputPath = env?.GITHUB_OUTPUT || null;
    await writeGitHubOutput('anomaly_count', String(digest.anomalies.length), githubOutputPath);
    await writeGitHubOutput('severity', digest.severity, githubOutputPath);
    await writeGitHubOutput('fail_closed', digest.fail_closed ? 'true' : 'false', githubOutputPath);
    await writeGitHubOutput('webhook_sent', webhookRes.sent ? 'true' : 'false', githubOutputPath);

    logger?.log?.(
      `[overnight-digest] Persisted digest for ${digest.utc_date} ` +
      `(severity=${digest.severity}, anomalies=${digest.anomalies.length}, webhook_sent=${webhookRes.sent}).`
    );
    resultPayload = { ...digest, persisted: Boolean(persisted), markdown, cleanup: cleanupResult };
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    const utcDate = digest?.utc_date || fallbackUtcDate;
    const githubRunId = digest?.github_run_id ?? fallbackRunId;
    const finalStatus = resolveRunCompletionStatus(digest, Boolean(primaryError), env);
    cleanupResult.final_status = finalStatus;
    const s7 = digest?.stage7 || null;
    const s7Result = String(s7?.result ?? env?.STAGE7_RESULT ?? '').trim().toLowerCase();
    const s7Dispatched = Number(s7?.dispatched_count ?? env?.STAGE7_DISPATCHED_COUNT ?? 0);
    const s7TailStage = String(s7?.tail_stage ?? env?.STAGE7_TAIL_STAGE ?? '').trim().toLowerCase();
    const preserveActiveKickoffTail = (Number.isFinite(s7Dispatched) && s7Dispatched > 0)
      || (s7Result !== 'failure' && s7Result !== 'cancelled' && s7Result !== 'skipped' && ACTIVE_STAGE7_TAIL_STAGES.has(s7TailStage));

    try {
      const cleared = await clearOvernightStageHeartbeat(sql, { githubRunId, preserveActiveKickoffTail, nowMs: safeNowMs });
      cleanupResult.heartbeat_cleared = Boolean(cleared?.cleared);
    } catch (err) {
      if (isFatalPgSqlError(err)) fatalCleanupErr = err;
      logger?.error?.('[overnight-digest] Heartbeat cleanup warning:', redactSecrets(err?.message || String(err)));
    }

    try {
      const marked = await markOvernightDailyRunCompleted(sql, { utcDate, githubRunId, status: finalStatus, nowMs: safeNowMs });
      cleanupResult.run_guard_updated = Boolean(marked?.updated);
    } catch (err) {
      if (isFatalPgSqlError(err) && !fatalCleanupErr) fatalCleanupErr = err;
      logger?.error?.('[overnight-digest] Daily run guard completion warning:', redactSecrets(err?.message || String(err)));
    }
  }

  if (fatalCleanupErr) throw fatalCleanupErr;
  return resultPayload;
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  const poolMax = clampInt(process.env.PG_POOL_MAX, 2, 1, 2);
  let digestOutcome = null;
  runFleetLifecycle(
    'overnight-digest',
    async ({ sql }) => {
      digestOutcome = await runOvernightDigest({ sql, env: process.env });
      return digestOutcome;
    },
    { sqlOptions: { max: poolMax, connection: { statement_timeout: 60_000 } }, enableHttpKeepAlive: false, skipStartupJitter: true }
  ).then(() => {
    if (shouldFailClosedOvernightDigest(digestOutcome)) {
      const codes = (digestOutcome.anomalies || []).map((a) => a.code).join(', ');
      console.error(`[-] Stage 8 Fail-Closed Gate: critical overnight anomalies detected (${codes}). Exiting non-zero.`);
      process.exitCode = 1;
    }
  }).catch((err) => {
    console.error('[-] Fatal Overnight Digest Error:', redactSecrets(err?.message || String(err)));
    process.exit(1);
  });
}
