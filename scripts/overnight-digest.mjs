#!/usr/bin/env node

/**
 * scripts/overnight-digest.mjs
 *
 * Stage 8 Unified Overnight Digest, Anomaly Evaluator, Audit Persistence, Heartbeat Cleanup & Webhook (`<= 255/418 NL`):
 * - Always clears the active `overnight_active_stage` heartbeat (`clearOvernightStageHeartbeat`)
 *   and marks the same-UTC-day run guard completed (`markOvernightDailyRunCompleted`) inside
 *   `finally` so stale heartbeats NEVER outlive the run (including on upstream failure/cancel).
 * - Delegates anomaly evaluation & fail-closed gating to `./lib/overnight-digest-anomalies.mjs`,
 *   persists automated `digest:<date>` vs isolated manual `digest_manual:<date>:<id>`, appends
 *   Markdown to `$GITHUB_STEP_SUMMARY`, and dispatches the SSRF-hardened anomaly webhook.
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
import {
  DEFAULT_CRON_DRIFT_WARN_MINUTES,
  DEFAULT_COOKIE_DAILY_WARN_THRESHOLD,
  DEFAULT_DB_GROWTH_WARN_PCT,
  DEFAULT_DB_GROWTH_WARN_BYTES,
  DEFAULT_PHASE1A_AUTH_DEGRADED_RATIO,
  DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_COUNT,
  DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_MIN_RATIO,
  DEFAULT_PHASE1B_REMAINING_DUE_CRITICAL_THRESHOLD,
  shouldFailClosedOvernightDigest,
  evaluateOvernightAnomalies
} from './lib/overnight-digest-anomalies.mjs';

const ACTIVE_STAGE7_TAIL_STAGES = new Set(['newborn_rehunt', 'newborn_rehunt_active']);

export {
  DEFAULT_CRON_DRIFT_WARN_MINUTES,
  DEFAULT_COOKIE_DAILY_WARN_THRESHOLD,
  DEFAULT_DB_GROWTH_WARN_PCT,
  DEFAULT_DB_GROWTH_WARN_BYTES,
  DEFAULT_PHASE1A_AUTH_DEGRADED_RATIO,
  DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_COUNT,
  DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_MIN_RATIO,
  DEFAULT_PHASE1B_REMAINING_DUE_CRITICAL_THRESHOLD,
  shouldFailClosedOvernightDigest,
  evaluateOvernightAnomalies,
  STAGE_DEFINITIONS,
  formatBytes,
  collectOvernightDigestTelemetry,
  validateAlertWebhookUrl,
  buildAnomalyWebhookPayload,
  dispatchOvernightAnomalyWebhook,
  renderOvernightDigestMarkdown
};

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
