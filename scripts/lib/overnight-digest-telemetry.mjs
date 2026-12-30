/**
 * scripts/lib/overnight-digest-telemetry.mjs
 *
 * Stage 8 Overnight Digest telemetry coordinator (`< 330 NL`, 0 SCCs):
 *   1. Stage 0..7 outcomes & run metadata
 *   2. Cron drift calculation (`run_started_at - scheduled_for_utc`)
 *   3. Stage 7 Tail Drain structured status (`http_status`, `tail_stage`, `error_count`)
 *   4. Delegates live PG16 SQL collectors (Phase 1B, Cookie Pool, Wake-Shield Latch, Phase 1A Auth-SERP, DB Growth)
 *      to `scripts/lib/overnight-digest-queries.mjs`.
 */

import { roundTo, toIsoOrNull, toTimestampMs } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { parseBoolFlag, parseOptionalWorkspaceId } from './fleet-matrix.mjs';
import {
  collectPhase1BTelemetry,
  collectPhase1BStampedStubTelemetry,
  collectPhase1BWorkBatchOrphans,
  collectCookiePoolTelemetry,
  collectWakeShieldState,
  collectPhase1AAuthTelemetry,
  collectDatabaseGrowthTelemetry
} from './overnight-digest-queries.mjs';

export const STAGE_DEFINITIONS = Object.freeze([
  Object.freeze({ id: 'preflight-guard', label: 'Stage 0 - Preflight Guard', envKey: 'STAGE0_RESULT', optionalPass2: false }),
  Object.freeze({ id: 'daily-pulse', label: 'Stage 1 - Daily Pulse', envKey: 'STAGE1_RESULT', optionalPass2: false }),
  Object.freeze({ id: 'phase1a-pass2', label: 'Stage 1 (Phase 1A Pass 2) - SERP Resume', envKey: 'STAGE1A_P2_RESULT', optionalPass2: true }),
  Object.freeze({ id: 'phase1a-pass3', label: 'Stage 1 (Phase 1A Pass 3) - SERP Final Resume', envKey: 'STAGE1A_P3_RESULT', optionalPass2: true }),
  Object.freeze({ id: 'phase1b-pass2', label: 'Stage 1 (Pass 2) - Phase 1B Resume', envKey: 'STAGE1P2_RESULT', optionalPass2: true }),
  Object.freeze({ id: 'phase1b-pass3', label: 'Stage 1 (Pass 3) - Phase 1B Final Resume', envKey: 'STAGE1P3_RESULT', optionalPass2: true }),
  Object.freeze({ id: 'creator-sync', label: 'Stage 2 - Creator Sync', envKey: 'STAGE2_RESULT', enabledEnvKey: 'STAGE2_ENABLED', dueEnvKey: 'STAGE2_HAS_DUE', optionalPass2: false }),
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
  if (typeof val === 'boolean') return 0;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function parseExplicitNonNegIntOrNull(val) {
  if (val === undefined || val === null || typeof val === 'boolean') return null;
  if (typeof val === 'number') return Number.isSafeInteger(val) && val >= 0 ? val : null;
  const trimmed = String(val).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function parseTerminalStage1AEnvSignals(env) {
  const p3Res = normalizeStageResult(env?.STAGE1A_P3_RESULT);
  const p2Res = normalizeStageResult(env?.STAGE1A_P2_RESULT);
  const prefix = (p3Res === 'success' || p3Res === 'failure')
    ? 'STAGE1A_P3'
    : ((p2Res === 'success' || p2Res === 'failure') ? 'STAGE1A_P2' : 'STAGE1');
  const terminalRemainingPhase1aDue = parseExplicitNonNegIntOrNull(env?.[`${prefix}_REMAINING_PHASE1A_DUE`]);
  const terminalNeedsPhase1aResume = String(env?.[`${prefix}_NEEDS_PHASE1A_RESUME`] ?? '').trim().toLowerCase() === 'true';
  return { terminalRemainingPhase1aDue, terminalNeedsPhase1aResume };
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
    disabled_by_setting: Boolean(def.enabledEnvKey && env?.[def.enabledEnvKey] === 'false'),
    skipped_zero_due: Boolean(def.dueEnvKey && env?.[def.dueEnvKey] === 'false')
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
  const dispatchedCount = toNonNegInt(env?.STAGE7_DISPATCHED_COUNT);
  const errorCount = toNonNegInt(env?.STAGE7_ERROR_COUNT);
  const outcomeOk = parseBoolFlag(env?.STAGE7_OUTCOME_OK, result !== 'failure' && errorCount === 0);
  return {
    result,
    http_status: httpStatus,
    tail_stage: tailStage,
    dispatched_count: dispatchedCount,
    error_count: errorCount,
    outcome_ok: outcomeOk
  };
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
  const rawRunStartedAt = env?.PREFLIGHT_RUN_STARTED_AT || '';
  const [phase1bRaw, stampedStubDb, phase1bBatches, cookiePool, wakeShieldState, phase1aAuthRaw, database] = await Promise.all([
    collectPhase1BTelemetry(sql, { utcDate: resolvedUtcDate, workspaceId: resolvedWid, githubRunId: resolvedRunId, runStartedAt: rawRunStartedAt, env, warnings: telemetryWarnings }),
    collectPhase1BStampedStubTelemetry(sql, { utcDate: resolvedUtcDate, workspaceId: resolvedWid, warnings: telemetryWarnings }),
    collectPhase1BWorkBatchOrphans(sql, { utcDate: resolvedUtcDate, workspaceId: resolvedWid, runStartedAt: rawRunStartedAt, warnings: telemetryWarnings }),
    collectCookiePoolTelemetry(sql, { utcDate: resolvedUtcDate, workspaceId: resolvedWid, warnings: telemetryWarnings }),
    collectWakeShieldState(sql, { utcDate: resolvedUtcDate, triggerOrigin: cronDrift.trigger_origin, nowMs: safeNowMs, warnings: telemetryWarnings }),
    collectPhase1AAuthTelemetry(sql, { utcDate: resolvedUtcDate, workspaceId: resolvedWid, warnings: telemetryWarnings }),
    collectDatabaseGrowthTelemetry(sql, { utcDate: resolvedUtcDate, githubRunId: resolvedRunId, warnings: telemetryWarnings })
  ]);
  const { terminalRemainingPhase1aDue, terminalNeedsPhase1aResume } = parseTerminalStage1AEnvSignals(env);
  const p1aActiveTotal = toNonNegInt(phase1aAuthRaw?.active_keywords_total);
  const p1aBaseUncrawled = toNonNegInt(phase1aAuthRaw?.uncrawled_keywords_today);
  const p1aReconciledUncrawled = terminalRemainingPhase1aDue !== null
    ? Math.max(p1aBaseUncrawled, terminalRemainingPhase1aDue)
    : p1aBaseUncrawled;
  const p1aReconciledCrawled = p1aActiveTotal > 0
    ? Math.max(0, Math.min(toNonNegInt(phase1aAuthRaw?.active_crawled_today), p1aActiveTotal - p1aReconciledUncrawled))
    : toNonNegInt(phase1aAuthRaw?.active_crawled_today);
  const p1aReconciledRatio = p1aActiveTotal > 0
    ? roundTo(Math.max(0, p1aActiveTotal - p1aReconciledUncrawled) / p1aActiveTotal, 4)
    : 1;
  const phase1aAuth = {
    ...phase1aAuthRaw,
    active_crawled_today: p1aReconciledCrawled,
    uncrawled_keywords_today: p1aReconciledUncrawled,
    coverage_ratio: p1aReconciledRatio,
    terminal_remaining_phase1a_due: terminalRemainingPhase1aDue,
    terminal_needs_phase1a_resume: terminalNeedsPhase1aResume
  };
  const stampedStubsTodayDb = toNonNegInt(stampedStubDb?.stamped_stubs_today);
  const totalStampedStubs = toNonNegInt(phase1bRaw?.total_stamped_stubs);
  const totalSameDayAttemptSkipped = toNonNegInt(phase1bRaw?.total_same_day_attempt_skipped);
  const stampedStubsTotal = Math.max(stampedStubsTodayDb, totalStampedStubs);
  const phase1b = {
    ...phase1bRaw,
    stamped_stubs_today_db: stampedStubsTodayDb,
    stamped_stubs_total: stampedStubsTotal,
    same_day_attempt_skipped_total: totalSameDayAttemptSkipped
  };
  const phase1bStampedStubs = {
    stamped_stubs_today_db: stampedStubsTodayDb,
    stamped_stubs_total: stampedStubsTotal,
    latest_stamped_stubs: toNonNegInt(phase1bRaw?.latest_stamped_stubs),
    total_stamped_stubs: totalStampedStubs,
    latest_same_day_attempt_skipped: toNonNegInt(phase1bRaw?.latest_same_day_attempt_skipped),
    total_same_day_attempt_skipped: totalSameDayAttemptSkipped,
    same_day_attempt_skipped_total: totalSameDayAttemptSkipped
  };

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
    phase1b_batches: phase1bBatches,
    phase1b_stamped_stubs: phase1bStampedStubs,
    phase1a_auth: phase1aAuth,
    stage7,
    cookie_pool: cookiePool,
    wake_shield_state: wakeShieldState,
    database,
    telemetry_warnings: telemetryWarnings
  };
}
