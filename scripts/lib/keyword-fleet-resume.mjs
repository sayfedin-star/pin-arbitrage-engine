/**
 * scripts/lib/keyword-fleet-resume.mjs
 *
 * Stage-2 Daily Pulse bounded Phase-1B & Phase-1A resume evaluators + unified 6-pool due-pin counter SSOT
 * (`countDueVelocityPins`, shared by Stage 0 `dispatch` and Stage 2 `consolidate`, `<= 418 NL`, 0 SCCs).
 * Strictly preserves all PR #28 / PR #39 resume & dismissal invariants:
 * - `phase1b_clean_no_wall_clock_hit` clean-completion suppression
 * - Per-scope `last_remaining_by_scope` monotonic-progress latch (`no_progress`)
 * - Per-scope `resume_count_by_scope` daily cap (max 2/UTC day per scope, isolated Phase 1A vs Phase 1B counters)
 * - Same-day `hydration_attempted_utc` exclusion (`notAttemptedTodaySql`) across ALL 6 pin pools
 * - Strictly folder-scoped `campaign_dismissed_pins` exclusion on `campaign_tracked_pins` and `workspace_newborn_pins`
 * - In-DAG `needs_resume` / `needs_phase1a_resume` mode for `trigger_source === 'overnight'`.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { parseJsonObject } from '../../src/utils.mjs';
import { TRENDS_CACHE_KINDS } from '../../src/lib/trends-cache-kinds.mjs';
import { cancelResponseBody, readBoundedResponseText } from '../../src/lib/bounded-response.mjs';
import { assertSafeAuthenticatedUrl } from '../../src/lib/safe-callback-url.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import { countDueVelocityPins } from './keyword-velocity-due-sql.mjs';
import {
  DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND,
  buildDailyPulseResumeScopeKey,
  buildDailyPulseResumeCounterKeyForKind,
  clearScopeProgressLatchForKind,
  resetScopeResumeBudgetForKind,
  readScopeResumeCounterForKind,
  persistResumeStateForKind,
  evaluatePhase1AResumeCore
} from './keyword-fleet-phase1a-resume.mjs';

export { countDueVelocityPins };

export function shouldRetainPhase1BWorkBatches({ primaryErr = null, stage1bResult = '', queueSummary = null } = {}) {
  const normStage1b = String(stage1bResult || '').trim().toLowerCase();
  return Boolean(
    primaryErr ||
    normStage1b === 'failure' ||
    normStage1b === 'cancelled' ||
    (normStage1b && normStage1b !== 'skipped' && !queueSummary) ||
    queueSummary?.seedingIncomplete ||
    Number(queueSummary?.unfinishedBatches || 0) > 0
  );
}

export function isTerminalPhase1BIncomplete({
  resumeRes = null,
  phase1aResumeRes = null,
  anyResumeDispatched = false,
  useInDagResume = false,
  queueSummary = null
} = {}) {
  const wantsResume = Boolean(resumeRes?.needs_resume || phase1aResumeRes?.needs_phase1a_resume);
  const resumeScheduled = Boolean(anyResumeDispatched || (useInDagResume && wantsResume));
  if (resumeScheduled) return false;
  if (wantsResume) return true;
  const hasUnfinishedQueue = Boolean(
    queueSummary?.seedingIncomplete ||
    Number(queueSummary?.unfinishedBatches || 0) > 0
  );
  const hasDeferrals = Number(resumeRes?.transient_deferred_count || 0) > 0;
  if (hasUnfinishedQueue || hasDeferrals) return true;
  if (resumeRes?.reason === 'phase1b_clean_no_wall_clock_hit') return false;
  return Number(resumeRes?.remaining_due || 0) > 25;
}

const DAILY_PULSE_MANIFEST_CACHE_KIND = TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST;
const DAILY_PULSE_RESUME_CACHE_KIND = TRENDS_CACHE_KINDS.DAILY_PULSE_RESUME_COUNT;
const MAX_DAILY_PULSE_RESUMES = 2;
const RETRYABLE_HTTP_STATUSES = new Set([0, 502, 503, 504]);

async function dispatchDailyPulseResumeViaServer({
  env = process.env, workspaceId = null, folderId = null, targetKeyword = '', intakeBatchId = '',
  enableSerpHarvest = false, fetchImpl = null, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms))
} = {}) {
  const baseUrl = String(env?.APP_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(env?.API_SECRET_KEY || '').trim();
  if (!baseUrl || !apiKey) return { ok: false, skipped: true, reason: !apiKey ? 'missing_api_secret_key' : 'missing_app_public_url', status: 0 };
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof doFetch !== 'function') return { ok: false, skipped: true, reason: 'fetch_unavailable', status: 0 };
  const targetUrl = `${baseUrl}/api/keywords/dispatch-workflow`;
  try { assertSafeAuthenticatedUrl(targetUrl, { label: 'APP_PUBLIC_URL' }); } catch (err) {
    return { ok: false, skipped: false, reason: 'insecure_callback_url', status: 0, error: redactSecrets(err?.message || String(err)).slice(0, 200), targetUrl: redactSecrets(targetUrl) };
  }
  const widVal = toPositiveIntOrNull(workspaceId);
  const body = JSON.stringify({
    workspace_id: widVal !== null ? widVal : 'all',
    folder_id: toPositiveIntOrNull(folderId) ? String(folderId) : '',
    target_keyword: String(targetKeyword || '').trim(),
    intake_batch_id: String(intakeBatchId || '').trim(),
    enable_serp_harvest: Boolean(enableSerpHarvest), force_refresh: false, force_fleet: true, source: 'daily_pulse_self_resume'
  });
  let status = 0, lastError = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    status = 0; lastError = '';
    try {
      const res = await doFetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, ...(widVal !== null ? { 'x-workspace-id': String(widVal) } : {}) },
        body, redirect: 'error', signal: AbortSignal.timeout(25_000)
      });
      status = Number(res?.status || 0);
      if (status >= 200 && status < 300) { await cancelResponseBody(res); return { ok: true, status, attempts: attempt, targetUrl }; }
      lastError = redactSecrets(await readBoundedResponseText(res, 64 * 1024).catch(() => '')).slice(0, 200);
    } catch (err) { status = 0; lastError = redactSecrets(err?.message || String(err)).slice(0, 200); }
    if (RETRYABLE_HTTP_STATUSES.has(status) && attempt < 3) { await sleepImpl(attempt * 3000); continue; }
    break;
  }
  return { ok: false, skipped: false, status, error: lastError, targetUrl };
}

async function loadManifestResumeSignals(sql, manifestKey = '') {
  const cleanKey = String(manifestKey || '').trim().slice(0, 255);
  if (typeof sql !== 'function' || !cleanKey) return { softWallClockHit: false, transientDeferredCount: 0 };
  const rows = await sql`
    SELECT payload FROM trends_cache
    WHERE cache_kind = ${DAILY_PULSE_MANIFEST_CACHE_KIND} AND country = 'GL'
      AND filter_key = ${cleanKey} AND expires_at > NOW()
    LIMIT 1;`;
  const payload = parseJsonObject(rows?.[0]?.payload, { fallback: null });
  const rawDeferred = Number(payload?.transient_deferred_count);
  return {
    softWallClockHit: Boolean(payload?.soft_wall_clock_hit === true),
    transientDeferredCount: Number.isFinite(rawDeferred) && rawDeferred > 0 ? Math.trunc(rawDeferred) : 0
  };
}

/**
 * Evaluates bounded Stage-1A SERP self-resume (`maxResumes = 2`, isolated `daily_pulse_phase1a_resume_count:<YYYY-MM-DD>`).
 */
export function evaluateAndDispatchPhase1AResume(sql, opts = {}) {
  return evaluatePhase1AResumeCore(sql, { ...opts, dispatchResumeFn: dispatchDailyPulseResumeViaServer });
}

/**
 * Resets the same-UTC-day Daily Pulse resume budgets (both Phase 1B & Phase 1A)
 * for the given scope when starting a fresh operator-initiated manual run or fresh overnight preflight run.
 * NEVER called on recursive `self_resume` passes or mid-DAG `overnight` Pass 2/3 stages.
 */
export async function resetDailyPulseScopeResumeBudget(sql, opts = {}) {
  const [phase1bReset, phase1aReset] = await Promise.all([
    resetScopeResumeBudgetForKind(sql, DAILY_PULSE_RESUME_CACHE_KIND, opts),
    resetScopeResumeBudgetForKind(sql, DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND, opts)
  ]);
  return { ...phase1bReset, reset: Boolean(phase1bReset?.reset || phase1aReset?.reset) };
}

/**
 * Evaluates whether Daily Pulse Stage 2 has unhydrated-today pins remaining after Phase 1B
 * across all 6 active pin pools and either signals in-DAG `phase1b-pass2` (`overnight` mode)
 * or triggers a bounded out-of-band Phase-1B-only self-resume, capped per scope at `MAX_DAILY_PULSE_RESUMES` (2).
 */
export async function evaluateAndDispatchDailyPulseResume(sql, {
  env = process.env, manifestKey = '', softWallClockHit = undefined, transientDeferredCount = undefined,
  queueSummary = null, remainingDueOverride = undefined,
  triggerSource = '', inDagResume = undefined, todayUtcIso = null,
  workspaceId = null, folderId = null, targetKeyword = '', intakeBatchId = '', velocityKeywordIds = [],
  enforceDailyFreshnessCap = false, runStartedAt = null,
  maxResumes = MAX_DAILY_PULSE_RESUMES, nowMs = Date.now(), fetchImpl = null, sleepImpl = undefined
} = {}) {
  const safeMax = Math.max(1, Math.min(5, Math.floor(Number(maxResumes) || MAX_DAILY_PULSE_RESUMES)));
  const resolvedUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(todayUtcIso || '')) ? String(todayUtcIso) : new Date(nowMs).toISOString().slice(0, 10);
  const counterKey = buildDailyPulseResumeCounterKeyForKind(DAILY_PULSE_RESUME_CACHE_KIND, resolvedUtcDate);
  const scopeKey = buildDailyPulseResumeScopeKey({ workspaceId, folderId, targetKeyword, intakeBatchId });
  const base = {
    counter_key: counterKey, scope_key: scopeKey, needs_resume: false, resume_dispatched: false,
    resume_count: 0, max_resumes: safeMax, remaining_due: 0, transient_deferred_count: 0, capped: false
  };
  if (typeof sql !== 'function') return { ...base, remaining_due: null, reason: 'db_unavailable' };
  const stage1bResult = String(env?.STAGE1B_RESULT || '').trim().toLowerCase();
  if (stage1bResult === 'skipped' || stage1bResult === 'cancelled') return { ...base, reason: `stage1b_${stage1bResult}` };

  const hasQueueClean = Boolean(queueSummary?.wasSeeded && Number(queueSummary.unfinishedBatches || 0) === 0);
  const hasQueueUnfinished = Boolean(queueSummary && (Number(queueSummary.unfinishedBatches || 0) > 0 || queueSummary.seedingIncomplete === true));
  const explicitDef = (transientDeferredCount !== undefined && transientDeferredCount !== null && Number.isFinite(Number(transientDeferredCount)) && Number(transientDeferredCount) > 0)
    ? Math.trunc(Number(transientDeferredCount)) : 0;
  const fallbackDeferred = hasQueueClean ? 0 : Math.max(explicitDef, hasQueueUnfinished ? Math.max(1, Math.trunc(Number(queueSummary.unfinishedPins) || 0)) : 0);

  let remainingDue = 0;
  if (remainingDueOverride !== undefined) {
    if (remainingDueOverride === null) return { ...base, transient_deferred_count: fallbackDeferred, remaining_due: null, reason: 'remaining_check_failed' };
    remainingDue = Math.max(0, Math.trunc(Number(remainingDueOverride) || 0));
  } else {
    try {
      remainingDue = await countDueVelocityPins(sql, {
        todayUtcIso: resolvedUtcDate, workspaceId, folderId, targetKeyword, intakeBatchId, velocityKeywordIds,
        enforceDailyFreshnessCap, runStartedAt
      });
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('[daily-pulse-resume] Remaining pin check warning:', redactSecrets(err?.message || String(err)));
      return { ...base, transient_deferred_count: fallbackDeferred, remaining_due: null, reason: 'remaining_check_failed' };
    }
  }
  const clearLatchSafe = () => clearScopeProgressLatchForKind(sql, DAILY_PULSE_RESUME_CACHE_KIND, counterKey, scopeKey, nowMs)
    .catch((err) => { if (isFatalPgSqlError(err)) throw err; });
  if (remainingDue <= 0) { await clearLatchSafe(); return { ...base, reason: 'complete' }; }

  const hasExplicitSoftWall = typeof softWallClockHit === 'boolean';
  const hasExplicitDeferred = transientDeferredCount !== undefined && transientDeferredCount !== null;
  let effectiveSoftWallClockHit = hasExplicitSoftWall ? softWallClockHit : false;
  let effectiveTransientDeferredCount = hasExplicitDeferred
    ? (Number.isFinite(Number(transientDeferredCount)) && Number(transientDeferredCount) > 0 ? Math.trunc(Number(transientDeferredCount)) : 0)
    : 0;
  const resolvedManifestKey = String(manifestKey || env?.MANIFEST_KEY || '').trim();
  if ((!hasExplicitSoftWall || !hasExplicitDeferred) && resolvedManifestKey) {
    const signals = await loadManifestResumeSignals(sql, resolvedManifestKey).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      return { softWallClockHit: false, transientDeferredCount: 0 };
    });
    if (!hasExplicitSoftWall) effectiveSoftWallClockHit = signals.softWallClockHit;
    if (!hasExplicitDeferred) effectiveTransientDeferredCount = signals.transientDeferredCount;
  }
  const hasAuthoritativeQueueClean = Boolean(queueSummary?.wasSeeded && Number(queueSummary.unfinishedBatches || 0) === 0);
  const hasAuthoritativeQueueUnfinished = Boolean(
    queueSummary && (Number(queueSummary.unfinishedBatches || 0) > 0 || queueSummary.seedingIncomplete === true)
  );
  if (hasAuthoritativeQueueClean) {
    effectiveSoftWallClockHit = false;
    effectiveTransientDeferredCount = 0;
  } else if (hasAuthoritativeQueueUnfinished) {
    effectiveTransientDeferredCount = Math.max(
      effectiveTransientDeferredCount,
      Math.max(1, Math.trunc(Number(queueSummary.unfinishedPins) || 0))
    );
  }
  const baseWithSignals = { ...base, transient_deferred_count: effectiveTransientDeferredCount };
  if (stage1bResult === 'success' && !effectiveSoftWallClockHit && effectiveTransientDeferredCount === 0) {
    await clearLatchSafe();
    console.log(`[Daily Pulse] Phase 1B completed cleanly (0 wall-clock deferrals, 0 transient deferrals / unfinished queue batches; ${remainingDue} remaining due pin(s) not deferred by Phase 1B, e.g. newly added mid-run) — no self-resume needed.`);
    return { ...baseWithSignals, remaining_due: remainingDue, reason: 'phase1b_clean_no_wall_clock_hit' };
  }

  const { prevPayload, prevCountByScope, prevByScope, currentCount, prevRemainingDue } =
    await readScopeResumeCounterForKind(sql, DAILY_PULSE_RESUME_CACHE_KIND, counterKey, scopeKey);
  if (currentCount >= safeMax) {
    await persistResumeStateForKind(sql, DAILY_PULSE_RESUME_CACHE_KIND, {
      counterKey, scopeKey, prevPayload, prevCountByScope, prevByScope,
      nextCount: currentCount, safeMax, remainingDue, todayUtcIso: resolvedUtcDate, nowMs
    }).catch((err) => { if (isFatalPgSqlError(err)) throw err; });
    return { ...baseWithSignals, remaining_due: remainingDue, resume_count: currentCount, capped: true, reason: 'max_resumes_reached' };
  }

  if (prevRemainingDue !== null && remainingDue >= prevRemainingDue) {
    await persistResumeStateForKind(sql, DAILY_PULSE_RESUME_CACHE_KIND, {
      counterKey, scopeKey, prevPayload, prevCountByScope, prevByScope,
      nextCount: currentCount, safeMax, remainingDue, todayUtcIso: resolvedUtcDate, nowMs
    }).catch((err) => { if (isFatalPgSqlError(err)) throw err; });
    console.log(`[Daily Pulse] Phase 1B self-resume halted (no progress: remaining=${remainingDue} >= prev=${prevRemainingDue}).`);
    return { ...baseWithSignals, remaining_due: remainingDue, prev_remaining_due: prevRemainingDue, resume_count: currentCount, reason: 'no_progress' };
  }

  const triggerTok = String(triggerSource || env?.TRIGGER_SOURCE || '').trim().toLowerCase();
  const useInDagResume = inDagResume !== undefined
    ? Boolean(inDagResume)
    : (triggerTok === 'overnight' || String(env?.IN_DAG_RESUME || '').trim().toLowerCase() === 'true');

  if (!useInDagResume) {
    const dispatchRes = await dispatchDailyPulseResumeViaServer({
      env, workspaceId, folderId, targetKeyword, intakeBatchId, enableSerpHarvest: false, fetchImpl, sleepImpl
    });
    if (!dispatchRes.ok) {
      return {
        ...baseWithSignals, needs_resume: true, remaining_due: remainingDue, resume_count: currentCount,
        reason: dispatchRes.reason || `dispatch_http_${dispatchRes.status || 0}`,
        ...(dispatchRes.error ? { error: dispatchRes.error } : {})
      };
    }
  }

  const nextCount = currentCount + 1;
  await persistResumeStateForKind(sql, DAILY_PULSE_RESUME_CACHE_KIND, {
    counterKey, scopeKey, prevPayload: {}, prevCountByScope, prevByScope,
    nextCount, safeMax, remainingDue, todayUtcIso: resolvedUtcDate, nowMs
  });
  return {
    ...baseWithSignals, needs_resume: true, resume_dispatched: !useInDagResume,
    remaining_due: remainingDue, resume_count: nextCount,
    reason: useInDagResume ? 'in_dag_resume_requested' : 'dispatched_phase1b_resume'
  };
}
