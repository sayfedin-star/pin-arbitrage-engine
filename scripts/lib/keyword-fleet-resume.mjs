/**
 * scripts/lib/keyword-fleet-resume.mjs
 *
 * Stage-2 Daily Pulse bounded Phase-1B resume evaluator & unified 6-pool due-pin counter SSOT
 * (`countDueVelocityPins`, shared by Stage 0 `dispatch` and Stage 2 `consolidate`, `<= 418 NL`, 0 SCCs).
 * Strictly preserves all PR #28 / PR #39 resume & dismissal invariants:
 * - `phase1b_clean_no_wall_clock_hit` clean-completion suppression
 * - Per-scope `last_remaining_by_scope` monotonic-progress latch (`no_progress`)
 * - Per-scope `resume_count_by_scope` daily cap (max 2/UTC day per scope)
 * - Same-day `hydration_attempted_utc` exclusion (`notAttemptedTodaySql`) across ALL 6 pin pools:
 *   `keyword_serp_positions`, `campaign_tracked_pins`, `workspace_watchlist`,
 *   `workspace_newborn_pins`, `workspace_creator_tracked_pins`, `competitor_board_pins`
 * - Strictly folder-scoped `campaign_dismissed_pins` exclusion on `campaign_tracked_pins` and `workspace_newborn_pins`
 * - In-DAG `needs_resume` mode for `trigger_source === 'overnight'` (zero duplicate out-of-band dispatch).
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { parseJsonObject } from '../../src/utils.mjs';
import { cancelResponseBody, readBoundedResponseText } from '../../src/lib/bounded-response.mjs';
import { assertSafeAuthenticatedUrl } from '../../src/lib/safe-callback-url.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import { countDueVelocityPins } from './keyword-velocity-due-sql.mjs';

export { countDueVelocityPins };

const DAILY_PULSE_MANIFEST_CACHE_KIND = 'daily_pulse_manifest';
const DAILY_PULSE_RESUME_CACHE_KIND = 'daily_pulse_resume_count';
const MAX_DAILY_PULSE_RESUMES = 2;
const RETRYABLE_HTTP_STATUSES = new Set([0, 502, 503, 504]);

function buildDailyPulseResumeScopeKey({ workspaceId = null, folderId = null, targetKeyword = '', intakeBatchId = '' } = {}) {
  const wid = toPositiveIntOrNull(workspaceId);
  const fid = toPositiveIntOrNull(folderId);
  const wTag = `w${wid ?? 'all'}`;
  if (fid !== null) return `${wTag}:f${fid}`;
  const batch = String(intakeBatchId || '').trim();
  if (batch) return `${wTag}:b${batch.slice(0, 48)}`;
  const kw = String(targetKeyword || '').trim().toLowerCase();
  return kw ? `${wTag}:k${kw.slice(0, 48)}` : `${wTag}:global`;
}

function buildDailyPulseResumeCounterKey(todayUtcIso) {
  const cleanDay = /^\d{4}-\d{2}-\d{2}$/.test(String(todayUtcIso || ''))
    ? String(todayUtcIso)
    : new Date().toISOString().slice(0, 10);
  return `daily_pulse_resume_count:${cleanDay}`;
}

async function loadManifestResumeSignals(sql, manifestKey = '') {
  const cleanKey = String(manifestKey || '').trim().slice(0, 255);
  if (typeof sql !== 'function' || !cleanKey) {
    return { softWallClockHit: false, transientDeferredCount: 0 };
  }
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

async function clearDailyPulseScopeProgressLatch(sql, counterKey, scopeKey, nowMs) {
  const [row] = await sql`
    SELECT payload FROM trends_cache
    WHERE cache_kind = ${DAILY_PULSE_RESUME_CACHE_KIND} AND country = 'GL' AND filter_key = ${counterKey} AND expires_at > NOW()
    LIMIT 1;
  `;
  const prev = parseJsonObject(row?.payload, { fallback: null });
  if (!prev) return;
  const byScope = (prev.last_remaining_by_scope && typeof prev.last_remaining_by_scope === 'object')
    ? { ...prev.last_remaining_by_scope } : {};
  const hadScope = Object.prototype.hasOwnProperty.call(byScope, scopeKey);
  const matchedTop = prev.scope_key === scopeKey || (!prev.scope_key && prev.last_remaining_due !== undefined);
  if (!hadScope && !matchedTop) return;
  delete byScope[scopeKey];
  const next = { ...prev, last_remaining_by_scope: byScope, updated_at: new Date(nowMs).toISOString() };
  if (matchedTop) {
    delete next.last_remaining_due;
    next.remaining_due = 0;
  }
  await sql`
    UPDATE trends_cache SET payload = ${jsonbParam(sql, next)}, updated_at = NOW()
    WHERE cache_kind = ${DAILY_PULSE_RESUME_CACHE_KIND} AND country = 'GL' AND filter_key = ${counterKey};
  `;
}

/**
 * Resets the same-UTC-day Daily Pulse resume budget (`resume_count_by_scope` & `last_remaining_by_scope`)
 * for the given scope when starting a fresh operator-initiated manual run or fresh overnight preflight run.
 * NEVER called on recursive `self_resume` passes or mid-DAG `overnight` Pass 2/3 stages.
 */
export async function resetDailyPulseScopeResumeBudget(sql, {
  todayUtcIso = new Date().toISOString().slice(0, 10),
  workspaceId = null,
  folderId = null,
  targetKeyword = '',
  intakeBatchId = '',
  nowMs = Date.now()
} = {}) {
  const counterKey = buildDailyPulseResumeCounterKey(todayUtcIso);
  const scopeKey = buildDailyPulseResumeScopeKey({ workspaceId, folderId, targetKeyword, intakeBatchId });
  if (typeof sql !== 'function') return { reset: false, counter_key: counterKey, scope_key: scopeKey };
  const [row] = await sql`
    SELECT payload FROM trends_cache
    WHERE cache_kind = ${DAILY_PULSE_RESUME_CACHE_KIND} AND country = 'GL' AND filter_key = ${counterKey} AND expires_at > NOW()
    LIMIT 1;
  `;
  const prev = parseJsonObject(row?.payload, { fallback: null });
  if (!prev) return { reset: false, counter_key: counterKey, scope_key: scopeKey };
  const isAllWsGlobal = toPositiveIntOrNull(workspaceId) === null && toPositiveIntOrNull(folderId) === null
    && !String(targetKeyword || '').trim() && !String(intakeBatchId || '').trim();
  const nextCountByScope = (prev.resume_count_by_scope && typeof prev.resume_count_by_scope === 'object')
    ? { ...prev.resume_count_by_scope } : {};
  const nextRemByScope = (prev.last_remaining_by_scope && typeof prev.last_remaining_by_scope === 'object')
    ? { ...prev.last_remaining_by_scope } : {};
  const hadEntry = isAllWsGlobal
    ? (Object.keys(nextCountByScope).length > 0 || Object.keys(nextRemByScope).length > 0 || Number(prev.resume_count || 0) > 0 || prev.last_remaining_due !== undefined)
    : (Object.prototype.hasOwnProperty.call(nextCountByScope, scopeKey) || Object.prototype.hasOwnProperty.call(nextRemByScope, scopeKey) || prev.scope_key === scopeKey || !prev.scope_key);
  if (!hadEntry) return { reset: false, counter_key: counterKey, scope_key: scopeKey };

  if (isAllWsGlobal) {
    for (const k of Object.keys(nextCountByScope)) delete nextCountByScope[k];
    for (const k of Object.keys(nextRemByScope)) delete nextRemByScope[k];
  } else {
    delete nextCountByScope[scopeKey];
    delete nextRemByScope[scopeKey];
  }
  const next = {
    ...prev,
    resume_count_by_scope: nextCountByScope,
    last_remaining_by_scope: nextRemByScope,
    updated_at: new Date(nowMs).toISOString()
  };
  if (isAllWsGlobal || prev.scope_key === scopeKey || !prev.scope_key) {
    next.resume_count = 0;
    next.remaining_due = 0;
    delete next.last_remaining_due;
  }
  await sql`
    UPDATE trends_cache SET payload = ${jsonbParam(sql, next)}, updated_at = NOW()
    WHERE cache_kind = ${DAILY_PULSE_RESUME_CACHE_KIND} AND country = 'GL' AND filter_key = ${counterKey};
  `;
  return { reset: true, counter_key: counterKey, scope_key: scopeKey };
}

async function persistTerminalRemainingDue(sql, {
  counterKey, scopeKey, prevPayload, prevCountByScope, prevByScope, currentCount, safeMax, remainingDue, todayUtcIso, nowMs
}) {
  const nextPayload = {
    ...prevPayload,
    resume_count: currentCount,
    resume_count_by_scope: { ...prevCountByScope, [scopeKey]: currentCount },
    max_resumes: safeMax,
    remaining_due: remainingDue,
    last_remaining_due: remainingDue,
    scope_key: scopeKey,
    last_remaining_by_scope: { ...prevByScope, [scopeKey]: remainingDue },
    today_utc: todayUtcIso,
    updated_at: new Date(nowMs).toISOString()
  };
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (${DAILY_PULSE_RESUME_CACHE_KIND}, 'GL', ${counterKey}, ${jsonbParam(sql, nextPayload)}, NOW() + INTERVAL '24 hours', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = EXCLUDED.payload,
      expires_at = EXCLUDED.expires_at,
      updated_at = NOW();
  `;
}

async function dispatchPhase1BOnlyResumeViaServer({
  env = process.env, workspaceId = null, folderId = null, targetKeyword = '', intakeBatchId = '',
  fetchImpl = null, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms))
} = {}) {
  const baseUrl = String(env?.APP_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(env?.API_SECRET_KEY || '').trim();
  if (!baseUrl || !apiKey) {
    return { ok: false, skipped: true, reason: !apiKey ? 'missing_api_secret_key' : 'missing_app_public_url', status: 0 };
  }
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof doFetch !== 'function') return { ok: false, skipped: true, reason: 'fetch_unavailable', status: 0 };
  const targetUrl = `${baseUrl}/api/keywords/dispatch-workflow`;
  try {
    assertSafeAuthenticatedUrl(targetUrl, { label: 'APP_PUBLIC_URL' });
  } catch (err) {
    return { ok: false, skipped: false, reason: 'insecure_callback_url', status: 0, error: redactSecrets(err?.message || String(err)).slice(0, 200), targetUrl: redactSecrets(targetUrl) };
  }
  const widVal = toPositiveIntOrNull(workspaceId);
  const body = JSON.stringify({
    workspace_id: widVal !== null ? widVal : 'all',
    folder_id: toPositiveIntOrNull(folderId) ? String(folderId) : '',
    target_keyword: String(targetKeyword || '').trim(),
    intake_batch_id: String(intakeBatchId || '').trim(),
    enable_serp_harvest: false, force_refresh: false, force_fleet: true, source: 'daily_pulse_self_resume'
  });
  let status = 0;
  let lastError = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    status = 0;
    lastError = '';
    try {
      const res = await doFetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, ...(widVal !== null ? { 'x-workspace-id': String(widVal) } : {}) },
        body, redirect: 'error', signal: AbortSignal.timeout(25_000)
      });
      status = Number(res?.status || 0);
      if (status >= 200 && status < 300) {
        await cancelResponseBody(res);
        return { ok: true, status, attempts: attempt, targetUrl };
      }
      lastError = redactSecrets(await readBoundedResponseText(res, 64 * 1024).catch(() => '')).slice(0, 200);
    } catch (err) {
      status = 0;
      lastError = redactSecrets(err?.message || String(err)).slice(0, 200);
    }
    if (RETRYABLE_HTTP_STATUSES.has(status) && attempt < 3) { await sleepImpl(attempt * 3000); continue; }
    break;
  }
  return { ok: false, skipped: false, status, error: lastError, targetUrl };
}

/**
 * Evaluates whether Daily Pulse Stage 2 has unhydrated-today pins remaining after Phase 1B
 * across all 6 active pin pools and either signals in-DAG `phase1b-pass2` (`overnight` mode)
 * or triggers a bounded out-of-band Phase-1B-only self-resume, capped per scope at `MAX_DAILY_PULSE_RESUMES` (2).
 */
export async function evaluateAndDispatchDailyPulseResume(sql, {
  env = process.env, manifestKey = '', softWallClockHit = undefined, transientDeferredCount = undefined,
  triggerSource = '', inDagResume = undefined, todayUtcIso = null,
  workspaceId = null, folderId = null, targetKeyword = '', intakeBatchId = '', velocityKeywordIds = [],
  maxResumes = MAX_DAILY_PULSE_RESUMES, nowMs = Date.now(), fetchImpl = null, sleepImpl = undefined
} = {}) {
  const safeMax = Math.max(1, Math.min(5, Math.floor(Number(maxResumes) || MAX_DAILY_PULSE_RESUMES)));
  const resolvedUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(todayUtcIso || ''))
    ? String(todayUtcIso)
    : new Date(nowMs).toISOString().slice(0, 10);
  const counterKey = buildDailyPulseResumeCounterKey(resolvedUtcDate);
  const scopeKey = buildDailyPulseResumeScopeKey({ workspaceId, folderId, targetKeyword, intakeBatchId });
  const base = {
    counter_key: counterKey, scope_key: scopeKey, needs_resume: false, resume_dispatched: false,
    resume_count: 0, max_resumes: safeMax, remaining_due: 0, transient_deferred_count: 0, capped: false
  };
  if (typeof sql !== 'function') return { ...base, remaining_due: null, reason: 'db_unavailable' };
  const stage1bResult = String(env?.STAGE1B_RESULT || '').trim().toLowerCase();
  if (stage1bResult === 'skipped' || stage1bResult === 'cancelled') {
    return { ...base, reason: `stage1b_${stage1bResult}` };
  }

  let remainingDue = 0;
  try {
    remainingDue = await countDueVelocityPins(sql, {
      todayUtcIso: resolvedUtcDate, workspaceId, folderId, targetKeyword, intakeBatchId, velocityKeywordIds
    });
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[daily-pulse-resume] Remaining pin check warning:', redactSecrets(err?.message || String(err)));
    return { ...base, remaining_due: null, reason: 'remaining_check_failed' };
  }
  const clearLatchSafe = () => clearDailyPulseScopeProgressLatch(sql, counterKey, scopeKey, nowMs).catch((err) => {
    if (isFatalPgSqlError(err)) throw err;
  });
  if (remainingDue <= 0) {
    await clearLatchSafe();
    return { ...base, reason: 'complete' };
  }

  const hasExplicitSoftWall = typeof softWallClockHit === 'boolean';
  const hasExplicitDeferred = transientDeferredCount !== undefined && transientDeferredCount !== null;
  let effectiveSoftWallClockHit = hasExplicitSoftWall ? softWallClockHit : false;
  let effectiveTransientDeferredCount = hasExplicitDeferred
    ? (Number.isFinite(Number(transientDeferredCount)) && Number(transientDeferredCount) > 0
      ? Math.trunc(Number(transientDeferredCount))
      : 0)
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
  const baseWithSignals = { ...base, transient_deferred_count: effectiveTransientDeferredCount };
  if (stage1bResult === 'success' && !effectiveSoftWallClockHit && effectiveTransientDeferredCount === 0) {
    await clearLatchSafe();
    console.log(`[Daily Pulse] Phase 1B completed cleanly (0 wall-clock deferrals, 0 transient Pidgets deferrals; ${remainingDue} remaining due pin(s) not deferred by Phase 1B, e.g. newly added mid-run) — no self-resume needed.`);
    return { ...baseWithSignals, remaining_due: remainingDue, reason: 'phase1b_clean_no_wall_clock_hit' };
  }

  const [counterRow] = await sql`
    SELECT payload FROM trends_cache
    WHERE cache_kind = ${DAILY_PULSE_RESUME_CACHE_KIND} AND country = 'GL' AND filter_key = ${counterKey} AND expires_at > NOW()
    LIMIT 1;
  `;
  const prevPayload = parseJsonObject(counterRow?.payload, { fallback: {} });
  const prevCountByScope = (prevPayload.resume_count_by_scope && typeof prevPayload.resume_count_by_scope === 'object')
    ? prevPayload.resume_count_by_scope : {};
  const prevByScope = (prevPayload.last_remaining_by_scope && typeof prevPayload.last_remaining_by_scope === 'object')
    ? prevPayload.last_remaining_by_scope : {};
  const sameScopeOrUnscoped = !prevPayload.scope_key || prevPayload.scope_key === scopeKey;
  const hasScopedCounts = Object.keys(prevCountByScope).length > 0;
  const hasScopedRemaining = Object.keys(prevByScope).length > 0;

  const rawCurrentCount = Object.prototype.hasOwnProperty.call(prevCountByScope, scopeKey)
    ? prevCountByScope[scopeKey]
    : (!hasScopedCounts && sameScopeOrUnscoped ? prevPayload.resume_count : 0);
  const currentCount = Math.max(0, Math.trunc(Number(rawCurrentCount || 0)));
  if (currentCount >= safeMax) {
    await persistTerminalRemainingDue(sql, {
      counterKey, scopeKey, prevPayload, prevCountByScope, prevByScope,
      currentCount, safeMax, remainingDue, todayUtcIso: resolvedUtcDate, nowMs
    }).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
    });
    return { ...baseWithSignals, remaining_due: remainingDue, resume_count: currentCount, capped: true, reason: 'max_resumes_reached' };
  }

  const rawPrevRemaining = Object.prototype.hasOwnProperty.call(prevByScope, scopeKey)
    ? prevByScope[scopeKey]
    : (!hasScopedRemaining && sameScopeOrUnscoped ? prevPayload.last_remaining_due : undefined);
  const prevRemainingDue = (rawPrevRemaining !== undefined && rawPrevRemaining !== null && Number.isFinite(Number(rawPrevRemaining)))
    ? Math.max(0, Math.trunc(Number(rawPrevRemaining)))
    : null;
  if (prevRemainingDue !== null && remainingDue >= prevRemainingDue) {
    await persistTerminalRemainingDue(sql, {
      counterKey, scopeKey, prevPayload, prevCountByScope, prevByScope,
      currentCount, safeMax, remainingDue, todayUtcIso: resolvedUtcDate, nowMs
    }).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
    });
    console.log(`[Daily Pulse] Phase 1B self-resume halted (no progress: remaining=${remainingDue} >= prev=${prevRemainingDue}).`);
    return { ...baseWithSignals, remaining_due: remainingDue, prev_remaining_due: prevRemainingDue, resume_count: currentCount, reason: 'no_progress' };
  }

  const triggerTok = String(triggerSource || env?.TRIGGER_SOURCE || '').trim().toLowerCase();
  const useInDagResume = inDagResume !== undefined
    ? Boolean(inDagResume)
    : (triggerTok === 'overnight' || String(env?.IN_DAG_RESUME || '').trim().toLowerCase() === 'true');

  if (!useInDagResume) {
    const dispatchRes = await dispatchPhase1BOnlyResumeViaServer({
      env, workspaceId, folderId, targetKeyword, intakeBatchId, fetchImpl, sleepImpl
    });
    if (!dispatchRes.ok) {
      return {
        ...baseWithSignals,
        needs_resume: true,
        remaining_due: remainingDue,
        resume_count: currentCount,
        reason: dispatchRes.reason || `dispatch_http_${dispatchRes.status || 0}`,
        ...(dispatchRes.error ? { error: dispatchRes.error } : {})
      };
    }
  }

  const nextCount = currentCount + 1;
  const nextPayload = {
    resume_count: nextCount,
    resume_count_by_scope: { ...prevCountByScope, [scopeKey]: nextCount },
    max_resumes: safeMax,
    remaining_due: remainingDue,
    last_remaining_due: remainingDue,
    scope_key: scopeKey,
    last_remaining_by_scope: { ...prevByScope, [scopeKey]: remainingDue },
    today_utc: resolvedUtcDate,
    updated_at: new Date(nowMs).toISOString()
  };
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (${DAILY_PULSE_RESUME_CACHE_KIND}, 'GL', ${counterKey}, ${jsonbParam(sql, nextPayload)}, NOW() + INTERVAL '24 hours', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = EXCLUDED.payload,
      expires_at = EXCLUDED.expires_at,
      updated_at = NOW();
  `;
  return {
    ...baseWithSignals,
    needs_resume: true,
    resume_dispatched: !useInDagResume,
    remaining_due: remainingDue,
    resume_count: nextCount,
    reason: useInDagResume ? 'in_dag_resume_requested' : 'dispatched_phase1b_resume'
  };
}
