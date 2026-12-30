#!/usr/bin/env node

/**
 * scripts/overnight-preflight.mjs
 *
 * Stage 0 Overnight Preflight Guard & Active Heartbeat Bootstrap:
 * - Resolves trigger provenance (`wake_shield_cron` | `github_schedule` | `manual`),
 *   canonical UTC date (`YYYY-MM-DD`), and scheduled UTC slot for Stage 8 cron drift.
 * - Atomically claims the same-UTC-day run guard via `claimOvernightDailyRunGuard`
 *   so GitHub's 03:17 UTC backup cron skips cleanly (`should_run=false`, 0 runner spend)
 *   whenever Cloudflare Wake-Shield's 01:17 UTC primary run already executed.
 * - Arms the 10-minute `overnight_active_stage` heartbeat (`stage: 'preflight'`) when running.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsonbParam } from '../src/db/client.mjs';
import { isFatalPgSqlError } from '../src/db/retry.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import {
  OVERNIGHT_STATE_CACHE_KIND,
  claimOvernightDailyRunGuard,
  writeOvernightStageHeartbeat
} from '../src/modules/overnight/overnight-state-store.mjs';
import { getSystemSettings } from '../src/modules/system/system-settings-store.mjs';
import { queryActiveCreatorsForDispatch } from './lib/creator-fleet-helpers.mjs';
import { clampInt } from './lib/fleet-matrix.mjs';
import { resetDailyPulseScopeResumeBudget } from './lib/keyword-fleet-resume.mjs';
import {
  runFleetLifecycle,
  parseOptionalWorkspaceId,
  writeGitHubOutput,
  appendStepSummary,
  renderMarkdownTable
} from './lib/fleet-runner.mjs';

export const VALID_TRIGGER_ORIGINS = Object.freeze(['manual', 'wake_shield_cron', 'github_schedule']);

const WAKE_SHIELD_SCHEDULED_TIME_UTC = '01:17:00.000Z';
const GITHUB_SCHEDULE_BACKUP_TIME_UTC = '03:17:00.000Z';
const WAKE_SHIELD_STATE_KEY = 'wake_shield_state';
const WAKE_SHIELD_STATE_TTL_MS = 365 * 86_400_000;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function sanitizeSummaryCell(val, maxLen = 80) {
  return redactSecrets(String(val ?? ''))
    .replace(/[\r\n\0|]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function firstNonBlankWorkspaceInput(env) {
  for (const candidate of [env?.WORKSPACE_ID, env?.INPUT_WORKSPACE_ID, env?.INPUT_WORKSPACE_SCOPE]) {
    if (candidate !== undefined && candidate !== null && String(candidate).trim() !== '') {
      return candidate;
    }
  }
  return undefined;
}

function parseClaimDailyGuardInput(rawVal) {
  if (rawVal === undefined || rawVal === null) return true;
  if (typeof rawVal === 'boolean') return rawVal;
  const norm = String(rawVal).trim().toLowerCase();
  if (!norm || norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  throw new Error(`Invalid INPUT_CLAIM_DAILY_GUARD boolean value: ${sanitizeSummaryCell(rawVal, 64)}`);
}

/**
 * Resolves trigger origin, UTC date, run start timestamp, scheduled slot, and workspace scope.
 */
export function resolvePreflightTriggerContext(env = process.env, { nowMs = Date.now() } = {}) {
  const safeNowMs = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
  const runStartedAt = new Date(safeNowMs).toISOString();
  const utcDate = runStartedAt.slice(0, 10);

  const eventName = String(env?.GITHUB_EVENT_NAME || '').trim().toLowerCase();
  const rawOrigin = String(env?.INPUT_TRIGGER_ORIGIN || '').trim().toLowerCase();
  let triggerOrigin = 'manual';
  if (eventName === 'schedule') {
    triggerOrigin = 'github_schedule';
  } else if (VALID_TRIGGER_ORIGINS.includes(rawOrigin)) {
    triggerOrigin = rawOrigin;
  }

  const rawScheduled = String(env?.INPUT_SCHEDULED_FOR_UTC || '').trim();
  let scheduledForUtc = '';
  if (triggerOrigin !== 'manual' && rawScheduled && ISO_DATETIME_RE.test(rawScheduled)) {
    const parsedMs = Date.parse(rawScheduled);
    if (Number.isFinite(parsedMs)) scheduledForUtc = new Date(parsedMs).toISOString();
  }
  if (!scheduledForUtc) {
    if (triggerOrigin === 'wake_shield_cron') {
      scheduledForUtc = `${utcDate}T${WAKE_SHIELD_SCHEDULED_TIME_UTC}`;
    } else if (triggerOrigin === 'github_schedule') {
      scheduledForUtc = `${utcDate}T${GITHUB_SCHEDULE_BACKUP_TIME_UTC}`;
    }
  }

  const workspaceId = parseOptionalWorkspaceId(firstNonBlankWorkspaceInput(env));
  const workspaceScope = workspaceId !== null ? String(workspaceId) : 'all';
  const claimDailyGuard = parseClaimDailyGuardInput(env?.INPUT_CLAIM_DAILY_GUARD);
  const githubRunId = String(env?.GITHUB_RUN_ID || '').trim() || null;

  return {
    nowMs: safeNowMs,
    utcDate,
    runStartedAt,
    triggerOrigin,
    scheduledForUtc,
    workspaceId,
    workspaceScope,
    claimDailyGuard,
    githubRunId
  };
}

/**
 * Executes Stage 0 same-UTC-day claim, heartbeat bootstrap, `$GITHUB_OUTPUT` emission,
 * and `$GITHUB_STEP_SUMMARY` reporting.
 */
export async function runOvernightPreflight({
  sql,
  env = process.env,
  nowMs = Date.now(),
  getSystemSettingsFn = getSystemSettings,
  queryActiveCreatorsForDispatchFn = queryActiveCreatorsForDispatch
} = {}) {
  const ctx = resolvePreflightTriggerContext(env, { nowMs });
  const githubOutputPath = env?.GITHUB_OUTPUT || null;
  const stepSummaryPath = env?.GITHUB_STEP_SUMMARY || null;

  const effectiveClaimDailyGuard = ctx.triggerOrigin === 'manual' && ctx.workspaceScope === 'all' && ctx.claimDailyGuard;

  const claim = await claimOvernightDailyRunGuard(sql, {
    utcDate: ctx.utcDate,
    githubRunId: ctx.githubRunId,
    triggerOrigin: ctx.triggerOrigin,
    workspaceScope: ctx.workspaceScope,
    claimDailyGuard: effectiveClaimDailyGuard,
    nowMs: ctx.nowMs
  });

  const sysSettings = await getSystemSettingsFn(sql);
  const rawStages = (sysSettings?.overnight_stages && typeof sysSettings.overnight_stages === 'object')
    ? sysSettings.overnight_stages
    : {};
  const overnightStages = {
    stage2_creator_sync: rawStages.stage2_creator_sync !== false,
    stage3_taxonomy: rawStages.stage3_taxonomy !== false,
    stage4_creator_metrics: rawStages.stage4_creator_metrics !== false,
    stage5_domain_intel: rawStages.stage5_domain_intel !== false
  };

  const shouldRun = Boolean(claim?.claimed);
  const skipReason = shouldRun ? '' : 'already_ran_today';

  let heartbeat = null;
  let aimdIdleResetCount = 0;
  let wakeShieldArmed = false;
  let stage2HasDue = false;
  if (shouldRun) {
    heartbeat = await writeOvernightStageHeartbeat(sql, {
      stage: 'preflight',
      workflow: 'overnight-orchestrator.yml',
      workspaceScope: ctx.workspaceScope,
      githubRunId: ctx.githubRunId,
      startedAt: ctx.runStartedAt,
      nowMs: ctx.nowMs
    });
    await resetDailyPulseScopeResumeBudget(sql, {
      todayUtcIso: ctx.utcDate,
      workspaceId: ctx.workspaceId,
      nowMs: ctx.nowMs
    }).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('[overnight-preflight] Resume counter reset warning:', redactSecrets(err?.message || String(err)));
    });

    if (typeof sql === 'function') {
      try {
        const resetRows = await sql`
          UPDATE public.workspace_cookie_pool
          SET aimd_target_rps = 2.0,
              aimd_generation = aimd_generation + 1,
              updated_at = NOW()
          WHERE (${ctx.workspaceId}::int IS NULL OR workspace_id = ${ctx.workspaceId}::int)
            AND is_enabled = TRUE
            AND cookie_health IN ('valid', 'untested')
            AND aimd_target_rps < 2.0
            AND backoff_strike_count = 0
            AND (auth_cooldown_until IS NULL OR auth_cooldown_until <= NOW())
            AND GREATEST(
              COALESCE(updated_at, created_at),
              COALESCE(cookie_checked_at, created_at),
              COALESCE(auth_cooldown_until, created_at)
            ) <= NOW() - INTERVAL '6 hours'
          RETURNING id;
        `;
        aimdIdleResetCount = Array.isArray(resetRows) ? resetRows.length : 0;
        if (aimdIdleResetCount > 0) {
          console.log(`[overnight-preflight] Reset ${aimdIdleResetCount} idle Zone-A cookie(s) (>= 6h idle, 0 strikes) to aimd_target_rps=2.0.`);
        }
      } catch (err) {
        if (isFatalPgSqlError(err)) throw err;
        console.warn('[overnight-preflight] Idle AIMD reset warning:', redactSecrets(err?.message || String(err)));
      }

      if (ctx.triggerOrigin === 'wake_shield_cron') {
        const wakeShieldPayload = {
          armed: true,
          last_fired_utc_date: ctx.utcDate,
          last_fired_at: ctx.runStartedAt,
          consecutive_misses: 0,
          last_miss_utc_date: null
        };
        const wakeShieldExpiresIso = new Date(ctx.nowMs + WAKE_SHIELD_STATE_TTL_MS).toISOString();
        try {
          await sql`
            INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
            VALUES (${OVERNIGHT_STATE_CACHE_KIND}, 'US', ${WAKE_SHIELD_STATE_KEY}, ${jsonbParam(sql, wakeShieldPayload)}, ${wakeShieldExpiresIso}::timestamptz, ${ctx.runStartedAt}::timestamptz)
            ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
              payload = EXCLUDED.payload,
              expires_at = EXCLUDED.expires_at,
              updated_at = EXCLUDED.updated_at;
          `;
          wakeShieldArmed = true;
        } catch (err) {
          if (isFatalPgSqlError(err)) throw err;
          console.warn('[overnight-preflight] Wake-Shield self-arm warning:', redactSecrets(err?.message || String(err)));
        }
      }
    }

    if (overnightStages.stage2_creator_sync) {
      stage2HasDue = true;
      if (typeof sql === 'function') {
        try {
          const dueCreators = await queryActiveCreatorsForDispatchFn(sql, { workspaceId: ctx.workspaceId });
          stage2HasDue = Array.isArray(dueCreators) && dueCreators.length > 0;
        } catch (err) {
          if (isFatalPgSqlError(err)) throw err;
          console.warn('[overnight-preflight] Stage 2 creator due probe warning (failing open):', redactSecrets(err?.message || String(err)));
          stage2HasDue = true;
        }
      }
    }
  }

  await writeGitHubOutput('should_run', shouldRun ? 'true' : 'false', githubOutputPath);
  await writeGitHubOutput('skip_reason', skipReason, githubOutputPath);
  await writeGitHubOutput('utc_date', ctx.utcDate, githubOutputPath);
  await writeGitHubOutput('run_started_at', ctx.runStartedAt, githubOutputPath);
  await writeGitHubOutput('trigger_origin', ctx.triggerOrigin, githubOutputPath);
  await writeGitHubOutput('scheduled_for_utc', ctx.scheduledForUtc, githubOutputPath);
  await writeGitHubOutput('run_stage2_creator_sync', overnightStages.stage2_creator_sync ? 'true' : 'false', githubOutputPath);
  await writeGitHubOutput('stage2_has_due', stage2HasDue ? 'true' : 'false', githubOutputPath);
  await writeGitHubOutput('run_stage3_taxonomy', overnightStages.stage3_taxonomy ? 'true' : 'false', githubOutputPath);
  await writeGitHubOutput('run_stage4_creator_metrics', overnightStages.stage4_creator_metrics ? 'true' : 'false', githubOutputPath);
  await writeGitHubOutput('run_stage5_domain_intel', overnightStages.stage5_domain_intel ? 'true' : 'false', githubOutputPath);

  if (stepSummaryPath) {
    const existing = claim?.existing && typeof claim.existing === 'object' ? claim.existing : null;
    const stagesSummary = [
      `S2:${overnightStages.stage2_creator_sync ? 'ON' : 'OFF'}`,
      `S3:${overnightStages.stage3_taxonomy ? 'ON' : 'OFF'}`,
      `S4:${overnightStages.stage4_creator_metrics ? 'ON' : 'OFF'}`,
      `S5:${overnightStages.stage5_domain_intel ? 'ON' : 'OFF'}`
    ].join(' · ');
    const rows = [
      ['Decision', shouldRun ? 'Proceed (`should_run=true`)' : 'Skip (`already_ran_today`)'],
      ['UTC Date', ctx.utcDate],
      ['Trigger Origin', sanitizeSummaryCell(ctx.triggerOrigin)],
      ['Scheduled Slot (UTC)', ctx.scheduledForUtc || 'n/a (manual)'],
      ['Run Started (UTC)', ctx.runStartedAt],
      ['Workspace Scope', ctx.workspaceScope === 'all' ? 'All Workspaces' : `Workspace #${ctx.workspaceScope}`],
      ['Claim Daily Guard', `${effectiveClaimDailyGuard ? 'true' : 'false'}${claim?.guard_claimed ? ' (`run_guard` claimed)' : ''}`],
      ['Overnight Stages', stagesSummary],
      ['Stage 2 Creator Due', shouldRun && overnightStages.stage2_creator_sync ? (stage2HasDue ? 'Yes' : 'No (0 due)') : 'Skipped']
    ];
    if (aimdIdleResetCount > 0) rows.push(['Idle AIMD Reset (>=6h)', `${aimdIdleResetCount} cookie(s) -> 2.0 RPS`]);
    if (!shouldRun && existing) {
      rows.push(['Prior Claim Origin', sanitizeSummaryCell(existing.trigger_origin || 'unknown')]);
      rows.push(['Prior Claim Run ID', sanitizeSummaryCell(existing.github_run_id || 'n/a')]);
      rows.push(['Prior Claimed At', sanitizeSummaryCell(existing.claimed_at || 'n/a')]);
    }
    const md = '## Stage 0: Overnight Preflight Guard\n\n'
      + renderMarkdownTable(['Field', 'Value'], rows, ['left', 'left'])
      + (shouldRun
        ? '\nActive overnight stage heartbeat armed (`stage: preflight`).\n'
        : '\nSame-UTC-day overnight run already executed; Stages 1–8 skipped cleanly (0 runner spend).\n');
    appendStepSummary(md, stepSummaryPath);
  }

  if (shouldRun) {
    console.log(
      `[overnight-preflight] Guard claimed for ${ctx.utcDate} ` +
      `(origin=${ctx.triggerOrigin}, scope=${ctx.workspaceScope}, claim_daily_guard=${effectiveClaimDailyGuard ? 'true' : 'false'}, scheduled=${ctx.scheduledForUtc || 'manual'}, stage2_has_due=${stage2HasDue}).`
    );
  } else {
    console.log(
      `[overnight-preflight] Skipping duplicate automated run for ${ctx.utcDate} ` +
      `(origin=${ctx.triggerOrigin}, claim_daily_guard=false, prior_run=${sanitizeSummaryCell(claim?.existing?.github_run_id || 'unknown')}).`
    );
  }

  return {
    should_run: shouldRun,
    skip_reason: skipReason,
    utc_date: ctx.utcDate,
    run_started_at: ctx.runStartedAt,
    trigger_origin: ctx.triggerOrigin,
    scheduled_for_utc: ctx.scheduledForUtc,
    workspace_scope: ctx.workspaceScope,
    claim_daily_guard: effectiveClaimDailyGuard,
    github_run_id: ctx.githubRunId,
    overnight_stages: overnightStages,
    stage2_has_due: stage2HasDue,
    aimd_idle_reset_count: aimdIdleResetCount,
    wake_shield_armed: wakeShieldArmed,
    claim,
    heartbeat
  };
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  const poolMax = clampInt(process.env.PG_POOL_MAX, 2, 1, 2);
  runFleetLifecycle(
    'overnight-preflight',
    async ({ sql }) => runOvernightPreflight({ sql, env: process.env }),
    {
      sqlOptions: { max: poolMax, connection: { statement_timeout: 30_000 } },
      enableHttpKeepAlive: false,
      skipStartupJitter: true
    }
  ).catch((err) => {
    console.error('[-] Fatal Overnight Preflight Error:', redactSecrets(err?.message || String(err)));
    process.exit(1);
  });
}
