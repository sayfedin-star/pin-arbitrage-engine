#!/usr/bin/env node

/**
 * scripts/overnight-digest.mjs
 *
 * Stage 8 Unified Overnight Digest, Anomaly Evaluator, Audit Persistence, Heartbeat Cleanup & Webhook:
 * - Always clears the active `overnight_active_stage` heartbeat (`clearOvernightStageHeartbeat`)
 *   and marks the same-UTC-day run guard completed (`markOvernightDailyRunCompleted`) inside
 *   `finally` so stale heartbeats NEVER outlive the run (including on upstream failure/cancel).
 * - Collects live PG16 telemetry, evaluates anomalies, persists the canonical daily audit row
 *   (`writeOvernightDigestRow`), appends unified Markdown to `$GITHUB_STEP_SUMMARY`, and fires
 *   the SSRF-hardened anomaly webhook ONLY when `anomalies.length > 0` and URL is configured.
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
import {
  runFleetLifecycle,
  writeGitHubOutput,
  appendStepSummary
} from './lib/fleet-runner.mjs';
import {
  STAGE_DEFINITIONS,
  formatBytes,
  collectOvernightDigestTelemetry
} from './lib/overnight-digest-telemetry.mjs';
import {
  validateAlertWebhookUrl,
  buildAnomalyWebhookPayload,
  dispatchOvernightAnomalyWebhook,
  renderOvernightDigestMarkdown
} from './lib/overnight-digest-helpers.mjs';

export const DEFAULT_CRON_DRIFT_WARN_MINUTES = 60;
export const DEFAULT_COOKIE_DAILY_WARN_THRESHOLD = 4000;
export const DEFAULT_DB_GROWTH_WARN_PCT = 20;
export const DEFAULT_DB_GROWTH_WARN_BYTES = 50 * 1024 * 1024;

export {
  STAGE_DEFINITIONS,
  formatBytes,
  collectOvernightDigestTelemetry,
  validateAlertWebhookUrl,
  buildAnomalyWebhookPayload,
  dispatchOvernightAnomalyWebhook,
  renderOvernightDigestMarkdown
};

export function shouldFailClosedOvernightDigest(digest) {
  return Boolean(digest && digest.severity === 'critical');
}

/**
 * Evaluates Stage 8 anomaly predicates across stage outcomes, cron drift, Phase 1B deferrals,
 * Stage 7 status/cutoff, cookie pool health/daily requests (observability only, zero daily_cap),
 * and PG16 DB size growth vs latest prior digest.
 */
export function evaluateOvernightAnomalies(telemetry, { env = process.env } = {}) {
  const cronDriftWarnMinutes = clampInt(env?.OVERNIGHT_CRON_DRIFT_WARN_MINUTES, DEFAULT_CRON_DRIFT_WARN_MINUTES, 1, 1440);
  const cookieDailyWarnThreshold = clampInt(env?.OVERNIGHT_COOKIE_DAILY_WARN_THRESHOLD, DEFAULT_COOKIE_DAILY_WARN_THRESHOLD, 100, 1_000_000);
  const dbGrowthWarnPct = clampInt(env?.OVERNIGHT_DB_GROWTH_WARN_PCT, DEFAULT_DB_GROWTH_WARN_PCT, 1, 500);
  const dbGrowthWarnBytes = clampInt(env?.OVERNIGHT_DB_GROWTH_WARN_BYTES, DEFAULT_DB_GROWTH_WARN_BYTES, 1024 * 1024, 100 * 1024 * 1024 * 1024);

  const anomalies = [];
  const stages = Array.isArray(telemetry?.stages) ? telemetry.stages : [];
  const preflightFailed = stages.find((s) => s.id === 'preflight-guard')?.result === 'failure';
  const anyStageCancelled = stages.some((s) => s.result === 'cancelled');

  for (const st of stages) {
    if (st.id === 'kickoff-tail') continue;
    if (st.result === 'failure') {
      anomalies.push({ code: 'stage_failure', severity: 'critical', stage: st.id, message: `${st.label} failed` });
    } else if (st.result === 'cancelled') {
      anomalies.push({ code: 'stage_cancelled', severity: 'warning', stage: st.id, message: `${st.label} was cancelled` });
    }
  }

  const cd = telemetry?.cron_drift || {};
  if (cd.scheduled_for_utc && typeof cd.drift_minutes === 'number' && cd.drift_minutes > cronDriftWarnMinutes) {
    anomalies.push({
      code: 'cron_drift_high',
      severity: 'warning',
      drift_minutes: cd.drift_minutes,
      threshold_minutes: cronDriftWarnMinutes,
      message: `Cron start drifted +${cd.drift_minutes}m past ${cd.scheduled_for_utc} (threshold > ${cronDriftWarnMinutes}m)`
    });
  }

  const p1b = telemetry?.phase1b || {};
  const unresolvedPhase1BCount = Math.max(Number(p1b.pidgets_deferred || 0), Number(p1b.remaining_due || 0));
  if (unresolvedPhase1BCount > 0 || p1b.terminal_needs_resume === true) {
    anomalies.push({
      code: 'pidgets_deferred',
      severity: 'critical',
      pidgets_deferred: Number(p1b.pidgets_deferred || 0),
      latest_transient_deferred: Number(p1b.latest_transient_deferred || 0),
      remaining_due: Number(p1b.remaining_due || 0),
      terminal_needs_resume: Boolean(p1b.terminal_needs_resume),
      message: `Phase 1B ended with unresolved telemetry loss (${unresolvedPhase1BCount} deferred/remaining pin(s)${p1b.terminal_needs_resume ? ', terminal needs_resume=true' : ''})`
    });
  }

  const s7 = telemetry?.stage7 || {};
  if (s7.result === 'cancelled') {
    anomalies.push({ code: 'stage_cancelled', severity: 'warning', stage: 'kickoff-tail', message: 'Stage 7 - Kickoff Overnight Tail was cancelled' });
  }
  const s7Expected = !preflightFailed && !anyStageCancelled && s7.result !== 'cancelled' && s7.result !== 'skipped';
  const s7BadStatus = s7.result === 'failure';
  if ((s7Expected && (s7BadStatus || s7.outcome_ok === false)) || Number(s7.error_count || 0) > 0) {
    anomalies.push({
      code: 'stage7_error',
      severity: 'critical',
      result: s7.result,
      http_status: Number(s7.http_status || 0),
      tail_stage: s7.tail_stage || '',
      error_count: Number(s7.error_count || 0),
      message: `Stage 7 Tail Drain error (result=${s7.result}, http=${s7.http_status || 0}, errors=${s7.error_count || 0})`
    });
  }
  if (s7.cutoff_reached === true) {
    anomalies.push({
      code: 'stage7_cutoff_reached',
      severity: 'warning',
      tail_stage: s7.tail_stage || 'cutoff_reached',
      message: 'Stage 7 reached Morning Cutoff UTC before draining remaining tail work'
    });
  }

  const cp = telemetry?.cookie_pool || {};
  if (Number(cp.total_cookies || 0) > 0 && Number(cp.healthy_count || 0) === 0) {
    anomalies.push({
      code: 'zero_healthy_cookies',
      severity: 'critical',
      total_cookies: Number(cp.total_cookies),
      cooldown_count: Number(cp.cooldown_count || 0),
      expired_count: Number(cp.expired_count || 0),
      message: `0/${cp.total_cookies} healthy Zone-A cookies available (cooldown=${cp.cooldown_count || 0}, expired=${cp.expired_count || 0})`
    });
  }
  if (Number(cp.max_cookie_daily_requests || 0) >= cookieDailyWarnThreshold) {
    anomalies.push({
      code: 'cookie_daily_requests_high',
      severity: 'warning',
      max_cookie_daily_requests: Number(cp.max_cookie_daily_requests),
      threshold: cookieDailyWarnThreshold,
      message: `Single-cookie daily requests reached ${cp.max_cookie_daily_requests} (threshold >= ${cookieDailyWarnThreshold})`
    });
  }

  const db = telemetry?.database || {};
  if (
    db.previous_db_size_bytes !== null &&
    Number(db.previous_db_size_bytes) > 0 &&
    typeof db.db_size_delta_pct === 'number' &&
    typeof db.db_size_delta_bytes === 'number' &&
    db.db_size_delta_pct >= dbGrowthWarnPct &&
    db.db_size_delta_bytes >= dbGrowthWarnBytes
  ) {
    anomalies.push({
      code: 'pg_db_size_spike',
      severity: 'warning',
      db_size_delta_bytes: db.db_size_delta_bytes,
      db_size_delta_pct: db.db_size_delta_pct,
      previous_utc_date: db.previous_utc_date,
      message: `PG16 DB grew +${formatBytes(db.db_size_delta_bytes)} (+${db.db_size_delta_pct}%) since ${db.previous_utc_date || 'previous digest'}`
    });
  }

  const severity = anomalies.some((a) => a.severity === 'critical')
    ? 'critical'
    : (anomalies.length > 0 ? 'warning' : 'ok');

  return {
    anomalies,
    severity,
    thresholds: {
      cron_drift_warn_minutes: cronDriftWarnMinutes,
      cookie_daily_warn_threshold: cookieDailyWarnThreshold,
      db_growth_warn_pct: dbGrowthWarnPct,
      db_growth_warn_bytes: dbGrowthWarnBytes
    }
  };
}

function resolveRunCompletionStatus(digest, hadFatalError, env = null) {
  const stages = (Array.isArray(digest?.stages) && digest.stages.length > 0)
    ? digest.stages
    : STAGE_DEFINITIONS.map((def) => ({
        id: def.id,
        result: String(env?.[def.envKey] ?? '').trim().toLowerCase()
      }));
  const preflightStage = stages.find((s) => s.id === 'preflight-guard');
  const downstreamStages = stages.filter((s) => s.id !== 'preflight-guard');
  if (stages.some((s) => s.result === 'cancelled')) return 'cancelled';
  if (preflightStage?.result === 'failure') return 'preflight_failed';
  const hasDownstreamSuccess = downstreamStages.some((s) => s.result === 'success');
  const hasDownstreamFailure = downstreamStages.some((s) => s.result === 'failure');
  const hasKnownDownstream = downstreamStages.some((s) => s.result && s.result !== 'unknown');
  if ((hadFatalError && hasKnownDownstream || hasDownstreamFailure) && !hasDownstreamSuccess) return 'preflight_failed';
  if (hadFatalError) return 'completed_with_errors';
  if (digest?.severity === 'critical') return 'completed_with_errors';
  if (digest?.severity === 'warning') return 'completed_with_warnings';
  return 'completed';
}

/**
 * Executes Stage 8 digest collection, anomaly evaluation, optional webhook alert,
 * audit row persistence, Markdown summary output, and guaranteed `finally` heartbeat cleanup.
 */
export async function runOvernightDigest({
  sql,
  env = process.env,
  nowMs = Date.now(),
  fetchImpl = null,
  sleepImpl = undefined,
  retryDelayMs = undefined,
  allowPrivateHosts = false,
  logger = console
} = {}) {
  const safeNowMs = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
  const fallbackUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(env?.PREFLIGHT_UTC_DATE || '').trim())
    ? String(env.PREFLIGHT_UTC_DATE).trim()
    : new Date(safeNowMs).toISOString().slice(0, 10);
  const fallbackRunId = String(env?.GITHUB_RUN_ID || '').trim() || null;

  let digest = null;
  let primaryError = null;
  let resultPayload = null;
  let fatalCleanupErr = null;
  const cleanupResult = { heartbeat_cleared: false, run_guard_updated: false, final_status: 'completed' };

  try {
    const telemetry = await collectOvernightDigestTelemetry(sql, { env, nowMs: safeNowMs });
    const evaluation = evaluateOvernightAnomalies(telemetry, { env });
    digest = {
      ...telemetry,
      anomalies: evaluation.anomalies,
      severity: evaluation.severity,
      fail_closed: evaluation.severity === 'critical',
      thresholds: evaluation.thresholds,
      webhook: null,
      webhook_delivery_error: null
    };

    const webhookRes = await dispatchOvernightAnomalyWebhook(digest, {
      webhookUrl: env?.OVERNIGHT_ALERT_WEBHOOK_URL || '',
      fetchImpl,
      ...(typeof sleepImpl === 'function' ? { sleepImpl } : {}),
      ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
      allowPrivateHosts,
      logger
    });
    digest.webhook = webhookRes;
    digest.webhook_delivery_error = webhookRes.error || null;

    const markdown = renderOvernightDigestMarkdown(digest);
    const stepSummaryPath = env?.GITHUB_STEP_SUMMARY || null;
    if (stepSummaryPath) appendStepSummary(markdown, stepSummaryPath);

    const persisted = await writeOvernightDigestRow(sql, {
      utcDate: digest.utc_date,
      githubRunId: digest.github_run_id,
      payload: digest,
      nowMs: safeNowMs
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

    resultPayload = {
      ...digest,
      persisted: Boolean(persisted),
      markdown,
      cleanup: cleanupResult
    };
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    const utcDate = digest?.utc_date || fallbackUtcDate;
    const githubRunId = digest?.github_run_id ?? fallbackRunId;
    const finalStatus = resolveRunCompletionStatus(digest, Boolean(primaryError), env);
    cleanupResult.final_status = finalStatus;

    try {
      const cleared = await clearOvernightStageHeartbeat(sql, { githubRunId, nowMs: safeNowMs });
      cleanupResult.heartbeat_cleared = Boolean(cleared?.cleared);
    } catch (err) {
      if (isFatalPgSqlError(err)) fatalCleanupErr = err;
      logger?.error?.('[overnight-digest] Heartbeat cleanup warning:', redactSecrets(err?.message || String(err)));
    }

    try {
      const marked = await markOvernightDailyRunCompleted(sql, {
        utcDate,
        githubRunId,
        status: finalStatus,
        nowMs: safeNowMs
      });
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
    {
      sqlOptions: { max: poolMax, connection: { statement_timeout: 60_000 } },
      enableHttpKeepAlive: false,
      skipStartupJitter: true
    }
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
