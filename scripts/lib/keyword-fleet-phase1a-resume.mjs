/**
 * scripts/lib/keyword-fleet-phase1a-resume.mjs
 *
 * Shared Daily Pulse resume primitives & bounded Phase-1A SERP self-resume evaluator
 * (`trends_cache`: `daily_pulse_phase1a_resume_count:<YYYY-MM-DD>`, `maxResumes = 2`, `<= 235/418 NL`, 0 SCCs).
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { parseJsonObject } from '../../src/utils.mjs';
import { TRENDS_CACHE_KINDS } from '../../src/lib/trends-cache-kinds.mjs';
import { activePhase1aKeywordScopeSql, isPhase1aDueSql } from '../../src/modules/keywords/phase1a-due-sql.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { splitCsv, toPositiveIntOrNull } from './fleet-matrix.mjs';

const DAILY_PULSE_MANIFEST_CACHE_KIND = TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST;
export const DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND = TRENDS_CACHE_KINDS.DAILY_PULSE_PHASE1A_RESUME_COUNT;
const MAX_DAILY_PULSE_PHASE1A_RESUMES = 2;

export function buildDailyPulseResumeScopeKey({ workspaceId = null, folderId = null, targetKeyword = '', intakeBatchId = '' } = {}) {
  const wid = toPositiveIntOrNull(workspaceId);
  const fid = toPositiveIntOrNull(folderId);
  const wTag = `w${wid ?? 'all'}`;
  if (fid !== null) return `${wTag}:f${fid}`;
  const batch = String(intakeBatchId || '').trim();
  if (batch) return `${wTag}:b${batch.slice(0, 48)}`;
  const kw = String(targetKeyword || '').trim().toLowerCase();
  return kw ? `${wTag}:k${kw.slice(0, 48)}` : `${wTag}:global`;
}

export function buildDailyPulseResumeCounterKeyForKind(cacheKind, todayUtcIso) {
  const cleanDay = /^\d{4}-\d{2}-\d{2}$/.test(String(todayUtcIso || '')) ? String(todayUtcIso) : new Date().toISOString().slice(0, 10);
  return `${cacheKind}:${cleanDay}`;
}

export async function clearScopeProgressLatchForKind(sql, cacheKind, counterKey, scopeKey, nowMs) {
  const [row] = await sql`
    SELECT payload FROM trends_cache
    WHERE cache_kind = ${cacheKind} AND country = 'GL' AND filter_key = ${counterKey} AND expires_at > NOW() LIMIT 1;`;
  const prev = parseJsonObject(row?.payload, { fallback: null });
  if (!prev) return;
  const byScope = (prev.last_remaining_by_scope && typeof prev.last_remaining_by_scope === 'object') ? { ...prev.last_remaining_by_scope } : {};
  const countByScope = (prev.resume_count_by_scope && typeof prev.resume_count_by_scope === 'object') ? { ...prev.resume_count_by_scope } : {};
  const matchedTop = prev.scope_key === scopeKey || (!prev.scope_key && prev.last_remaining_due !== undefined);
  if (!Object.prototype.hasOwnProperty.call(byScope, scopeKey) && !matchedTop) return;
  delete byScope[scopeKey];
  const next = { ...prev, last_remaining_by_scope: byScope, updated_at: new Date(nowMs).toISOString() };
  if (matchedTop) { delete next.last_remaining_due; next.remaining_due = 0; }
  if (Object.keys(countByScope).length === 0 && Object.keys(byScope).length === 0 && Number(next.resume_count || 0) === 0 && Number(next.remaining_due || 0) === 0) {
    await sql`DELETE FROM trends_cache WHERE cache_kind = ${cacheKind} AND country = 'GL' AND filter_key = ${counterKey};`;
    return;
  }
  await sql`UPDATE trends_cache SET payload = ${jsonbParam(sql, next)}, updated_at = NOW() WHERE cache_kind = ${cacheKind} AND country = 'GL' AND filter_key = ${counterKey};`;
}

export async function resetScopeResumeBudgetForKind(sql, cacheKind, {
  todayUtcIso = new Date().toISOString().slice(0, 10),
  workspaceId = null, folderId = null, targetKeyword = '', intakeBatchId = '', nowMs = Date.now()
} = {}) {
  const counterKey = buildDailyPulseResumeCounterKeyForKind(cacheKind, todayUtcIso);
  const scopeKey = buildDailyPulseResumeScopeKey({ workspaceId, folderId, targetKeyword, intakeBatchId });
  if (typeof sql !== 'function') return { reset: false, counter_key: counterKey, scope_key: scopeKey };
  const [row] = await sql`
    SELECT payload FROM trends_cache
    WHERE cache_kind = ${cacheKind} AND country = 'GL' AND filter_key = ${counterKey} AND expires_at > NOW() LIMIT 1;`;
  const prev = parseJsonObject(row?.payload, { fallback: null });
  if (!prev) return { reset: false, counter_key: counterKey, scope_key: scopeKey };
  const isAllWsGlobal = toPositiveIntOrNull(workspaceId) === null && toPositiveIntOrNull(folderId) === null
    && !String(targetKeyword || '').trim() && !String(intakeBatchId || '').trim();
  const nextCountByScope = (prev.resume_count_by_scope && typeof prev.resume_count_by_scope === 'object') ? { ...prev.resume_count_by_scope } : {};
  const nextRemByScope = (prev.last_remaining_by_scope && typeof prev.last_remaining_by_scope === 'object') ? { ...prev.last_remaining_by_scope } : {};
  const hadEntry = isAllWsGlobal
    ? (Object.keys(nextCountByScope).length > 0 || Object.keys(nextRemByScope).length > 0 || Number(prev.resume_count || 0) > 0 || Number(prev.remaining_due || 0) > 0 || prev.last_remaining_due !== undefined)
    : (Object.prototype.hasOwnProperty.call(nextCountByScope, scopeKey) || Object.prototype.hasOwnProperty.call(nextRemByScope, scopeKey) || prev.scope_key === scopeKey || !prev.scope_key);
  if (!hadEntry) return { reset: false, counter_key: counterKey, scope_key: scopeKey };
  if (isAllWsGlobal) {
    for (const k of Object.keys(nextCountByScope)) delete nextCountByScope[k];
    for (const k of Object.keys(nextRemByScope)) delete nextRemByScope[k];
  } else {
    delete nextCountByScope[scopeKey];
    delete nextRemByScope[scopeKey];
  }
  const next = { ...prev, resume_count_by_scope: nextCountByScope, last_remaining_by_scope: nextRemByScope, updated_at: new Date(nowMs).toISOString() };
  if (isAllWsGlobal || prev.scope_key === scopeKey || !prev.scope_key) { next.resume_count = 0; next.remaining_due = 0; delete next.last_remaining_due; }
  if (Object.keys(nextCountByScope).length === 0 && Object.keys(nextRemByScope).length === 0 && Number(next.resume_count || 0) === 0 && Number(next.remaining_due || 0) === 0) {
    await sql`DELETE FROM trends_cache WHERE cache_kind = ${cacheKind} AND country = 'GL' AND filter_key = ${counterKey};`;
    return { reset: true, counter_key: counterKey, scope_key: scopeKey };
  }
  await sql`UPDATE trends_cache SET payload = ${jsonbParam(sql, next)}, updated_at = NOW() WHERE cache_kind = ${cacheKind} AND country = 'GL' AND filter_key = ${counterKey};`;
  return { reset: true, counter_key: counterKey, scope_key: scopeKey };
}

export async function readScopeResumeCounterForKind(sql, cacheKind, counterKey, scopeKey) {
  const [counterRow] = await sql`
    SELECT payload FROM trends_cache
    WHERE cache_kind = ${cacheKind} AND country = 'GL' AND filter_key = ${counterKey} AND expires_at > NOW() LIMIT 1;`;
  const prevPayload = parseJsonObject(counterRow?.payload, { fallback: {} });
  const prevCountByScope = (prevPayload.resume_count_by_scope && typeof prevPayload.resume_count_by_scope === 'object') ? prevPayload.resume_count_by_scope : {};
  const prevByScope = (prevPayload.last_remaining_by_scope && typeof prevPayload.last_remaining_by_scope === 'object') ? prevPayload.last_remaining_by_scope : {};
  const sameScopeOrUnscoped = !prevPayload.scope_key || prevPayload.scope_key === scopeKey;
  const rawCount = Object.prototype.hasOwnProperty.call(prevCountByScope, scopeKey)
    ? prevCountByScope[scopeKey] : (Object.keys(prevCountByScope).length === 0 && sameScopeOrUnscoped ? prevPayload.resume_count : 0);
  const rawPrevRem = Object.prototype.hasOwnProperty.call(prevByScope, scopeKey)
    ? prevByScope[scopeKey] : (Object.keys(prevByScope).length === 0 && sameScopeOrUnscoped ? prevPayload.last_remaining_due : undefined);
  const prevRemainingDue = (rawPrevRem !== undefined && rawPrevRem !== null && Number.isFinite(Number(rawPrevRem)))
    ? Math.max(0, Math.trunc(Number(rawPrevRem))) : null;
  return { prevPayload, prevCountByScope, prevByScope, currentCount: Math.max(0, Math.trunc(Number(rawCount || 0))), prevRemainingDue };
}

export async function persistResumeStateForKind(sql, cacheKind, {
  counterKey, scopeKey, prevPayload, prevCountByScope, prevByScope, nextCount, safeMax, remainingDue, todayUtcIso, nowMs
}) {
  const nextPayload = {
    ...(prevPayload || {}), resume_count: nextCount, resume_count_by_scope: { ...prevCountByScope, [scopeKey]: nextCount },
    max_resumes: safeMax, remaining_due: remainingDue, last_remaining_due: remainingDue, scope_key: scopeKey,
    last_remaining_by_scope: { ...prevByScope, [scopeKey]: remainingDue }, today_utc: todayUtcIso, updated_at: new Date(nowMs).toISOString()
  };
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (${cacheKind}, 'GL', ${counterKey}, ${jsonbParam(sql, nextPayload)}, NOW() + INTERVAL '24 hours', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();`;
}

async function countDuePhase1AKeywords(sql, {
  todayUtcIso = new Date().toISOString().slice(0, 10), workspaceId = null, folderId = null, targetKeyword = '', intakeBatchId = ''
} = {}) {
  if (typeof sql !== 'function') return 0;
  const cleanDay = /^\d{4}-\d{2}-\d{2}$/.test(String(todayUtcIso || '')) ? String(todayUtcIso) : new Date().toISOString().slice(0, 10);
  const wid = toPositiveIntOrNull(workspaceId), fid = toPositiveIntOrNull(folderId);
  const cleanBatch = String(intakeBatchId || '').trim(), terms = splitCsv(String(targetKeyword || ''), { lower: true, unique: true });
  const scopeSql = activePhase1aKeywordScopeSql(sql, { wkAlias: 'wk', folderId: fid });
  const dueSql = isPhase1aDueSql(sql, { wkAlias: 'wk', utcDate: cleanDay });
  const rows = await sql`
    SELECT COUNT(*)::int AS phase1a_due_count
    FROM public.workspace_keywords wk
    JOIN public.tracked_keywords tk ON tk.id = wk.keyword_id
    WHERE wk.is_active = TRUE
      AND (${wid}::int IS NULL OR wk.workspace_id = ${wid})
      AND ${scopeSql}
      AND (${terms.length > 0}::boolean = FALSE OR LOWER(tk.keyword) = ANY(${terms}::text[]))
      AND (${Boolean(cleanBatch)}::boolean = FALSE OR (
        wk.metadata->>'intake_batch_id' = ${cleanBatch}
        OR (jsonb_typeof(wk.metadata->'intake_batches') = 'object' AND wk.metadata->'intake_batches' ? ${cleanBatch})
      ))
      AND ${dueSql};`;
  return Math.max(0, Math.trunc(Number(rows?.[0]?.phase1a_due_count ?? rows?.[0]?.remaining_phase1a_due ?? rows?.[0]?.cnt ?? 0) || 0));
}

async function countRecoverableAuthCookiesAcrossDueWorkspaces(sql, {
  todayUtcIso, workspaceId = null, folderId = null, targetKeyword = '', intakeBatchId = ''
} = {}) {
  if (typeof sql !== 'function') return null;
  const cleanDay = /^\d{4}-\d{2}-\d{2}$/.test(String(todayUtcIso || '')) ? String(todayUtcIso) : new Date().toISOString().slice(0, 10);
  const wid = toPositiveIntOrNull(workspaceId), fid = toPositiveIntOrNull(folderId);
  const cleanBatch = String(intakeBatchId || '').trim(), terms = splitCsv(String(targetKeyword || ''), { lower: true, unique: true });
  const scopeSql = activePhase1aKeywordScopeSql(sql, { wkAlias: 'wk', folderId: fid });
  const dueSql = isPhase1aDueSql(sql, { wkAlias: 'wk', utcDate: cleanDay });
  try {
    const rows = await sql`
      SELECT COUNT(wcp.id)::int AS recoverable_cookie_count
      FROM public.workspace_cookie_pool wcp
      WHERE wcp.is_enabled = TRUE
        AND COALESCE(NULLIF(LOWER(wcp.cookie_health), ''), 'untested') IN ('valid', 'untested')
        AND wcp.workspace_id IN (
          SELECT DISTINCT wk.workspace_id
          FROM public.workspace_keywords wk
          JOIN public.tracked_keywords tk ON tk.id = wk.keyword_id
          WHERE wk.is_active = TRUE
            AND (${wid}::int IS NULL OR wk.workspace_id = ${wid})
            AND ${scopeSql}
            AND (${terms.length > 0}::boolean = FALSE OR LOWER(tk.keyword) = ANY(${terms}::text[]))
            AND (${Boolean(cleanBatch)}::boolean = FALSE OR (
              wk.metadata->>'intake_batch_id' = ${cleanBatch}
              OR (jsonb_typeof(wk.metadata->'intake_batches') = 'object' AND wk.metadata->'intake_batches' ? ${cleanBatch})
            ))
            AND ${dueSql}
        );`;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || row.recoverable_cookie_count === undefined || row.recoverable_cookie_count === null) return null;
    return Math.max(0, Math.trunc(Number(row.recoverable_cookie_count) || 0));
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return null;
  }
}

/** Evaluates bounded Stage-1A SERP self-resume (`maxResumes = 2`, isolated `daily_pulse_phase1a_resume_count:<YYYY-MM-DD>`). */
export async function evaluatePhase1AResumeCore(sql, {
  env = process.env, manifestKey = '', phase1aSoftWallClockHit = undefined, phase1aAuthDeferredCount = undefined,
  triggerSource = '', inDagResume = undefined, todayUtcIso = null,
  workspaceId = null, folderId = null, targetKeyword = '', intakeBatchId = '',
  maxResumes = MAX_DAILY_PULSE_PHASE1A_RESUMES, nowMs = Date.now(), fetchImpl = null, sleepImpl = undefined,
  dispatchResumeFn = null
} = {}) {
  const safeMax = Math.max(1, Math.min(5, Math.floor(Number(maxResumes) || MAX_DAILY_PULSE_PHASE1A_RESUMES)));
  const resolvedUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(todayUtcIso || '')) ? String(todayUtcIso) : new Date(nowMs).toISOString().slice(0, 10);
  const counterKey = buildDailyPulseResumeCounterKeyForKind(DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND, resolvedUtcDate);
  const scopeKey = buildDailyPulseResumeScopeKey({ workspaceId, folderId, targetKeyword, intakeBatchId });
  const base = {
    counter_key: counterKey, scope_key: scopeKey, needs_phase1a_resume: false, phase1a_resume_dispatched: false,
    resume_count: 0, max_resumes: safeMax, remaining_phase1a_due: 0, capped: false
  };
  if (typeof sql !== 'function') return { ...base, reason: 'db_unavailable' };
  const stage1aResult = String(env?.STAGE1A_RESULT || '').trim().toLowerCase();
  if (stage1aResult === 'skipped' || stage1aResult === 'cancelled') return { ...base, reason: `stage1a_${stage1aResult}` };

  let remainingDue = 0;
  try {
    remainingDue = await countDuePhase1AKeywords(sql, { todayUtcIso: resolvedUtcDate, workspaceId, folderId, targetKeyword, intakeBatchId });
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[daily-pulse-phase1a-resume] Remaining keyword check warning:', redactSecrets(err?.message || String(err)));
    return { ...base, reason: 'remaining_check_failed' };
  }
  const clearLatchSafe = () => clearScopeProgressLatchForKind(sql, DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND, counterKey, scopeKey, nowMs).catch((err) => { if (isFatalPgSqlError(err)) throw err; });
  if (remainingDue <= 0) { await clearLatchSafe(); return { ...base, reason: 'complete' }; }

  const explicitWall = typeof phase1aSoftWallClockHit === 'boolean';
  const hasExplicitAuthDef = phase1aAuthDeferredCount !== undefined && phase1aAuthDeferredCount !== null;
  const explicitAuthHit = hasExplicitAuthDef && Number.isFinite(Number(phase1aAuthDeferredCount)) && Number(phase1aAuthDeferredCount) > 0;
  let effectiveHit = (explicitWall && phase1aSoftWallClockHit) || explicitAuthHit;
  const resolvedManifestKey = String(manifestKey || env?.MANIFEST_KEY || '').trim();
  if (!effectiveHit && (!explicitWall || !hasExplicitAuthDef) && resolvedManifestKey) {
    effectiveHit = await sql`
      SELECT payload FROM trends_cache
      WHERE cache_kind = ${DAILY_PULSE_MANIFEST_CACHE_KIND} AND country = 'GL' AND filter_key = ${resolvedManifestKey} AND expires_at > NOW() LIMIT 1;`
      .then((rows) => {
        const payload = parseJsonObject(rows?.[0]?.payload, { fallback: null });
        const mWall = !explicitWall && payload?.phase1a_soft_wall_clock_hit === true;
        const mDef = !hasExplicitAuthDef && Number(payload?.phase1a_auth_deferred_count) > 0;
        return Boolean(mWall || mDef);
      })
      .catch((err) => { if (isFatalPgSqlError(err)) throw err; return false; });
  }
  if (stage1aResult === 'success' && !effectiveHit) {
    await clearLatchSafe();
    return { ...base, remaining_phase1a_due: remainingDue, reason: 'phase1a_clean_no_wall_clock_hit' };
  }
  const recoverableCookies = await countRecoverableAuthCookiesAcrossDueWorkspaces(sql, { todayUtcIso: resolvedUtcDate, workspaceId, folderId, targetKeyword, intakeBatchId });
  if (recoverableCookies === 0) {
    await clearLatchSafe();
    return { ...base, remaining_phase1a_due: remainingDue, reason: 'no_recoverable_auth_cookies' };
  }

  const { prevPayload, prevCountByScope, prevByScope, currentCount, prevRemainingDue } =
    await readScopeResumeCounterForKind(sql, DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND, counterKey, scopeKey);
  if (currentCount >= safeMax) {
    await persistResumeStateForKind(sql, DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND, { counterKey, scopeKey, prevPayload, prevCountByScope, prevByScope, nextCount: currentCount, safeMax, remainingDue, todayUtcIso: resolvedUtcDate, nowMs })
      .catch((err) => { if (isFatalPgSqlError(err)) throw err; });
    return { ...base, remaining_phase1a_due: remainingDue, resume_count: currentCount, capped: true, reason: 'max_resumes_reached' };
  }
  if (prevRemainingDue !== null && remainingDue >= prevRemainingDue) {
    await persistResumeStateForKind(sql, DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND, { counterKey, scopeKey, prevPayload, prevCountByScope, prevByScope, nextCount: currentCount, safeMax, remainingDue, todayUtcIso: resolvedUtcDate, nowMs })
      .catch((err) => { if (isFatalPgSqlError(err)) throw err; });
    return { ...base, remaining_phase1a_due: remainingDue, prev_remaining_phase1a_due: prevRemainingDue, resume_count: currentCount, reason: 'no_progress' };
  }
  const triggerTok = String(triggerSource || env?.TRIGGER_SOURCE || '').trim().toLowerCase();
  const useInDagResume = inDagResume !== undefined ? Boolean(inDagResume) : (triggerTok === 'overnight' || String(env?.IN_DAG_RESUME || '').trim().toLowerCase() === 'true');
  if (!useInDagResume) {
    if (typeof dispatchResumeFn !== 'function') return { ...base, needs_phase1a_resume: true, remaining_phase1a_due: remainingDue, resume_count: currentCount, reason: 'dispatch_unavailable' };
    const dispatchRes = await dispatchResumeFn({ env, workspaceId, folderId, targetKeyword, intakeBatchId, enableSerpHarvest: true, fetchImpl, sleepImpl });
    if (!dispatchRes.ok) {
      return { ...base, needs_phase1a_resume: true, remaining_phase1a_due: remainingDue, resume_count: currentCount, reason: dispatchRes.reason || `dispatch_http_${dispatchRes.status || 0}`, ...(dispatchRes.error ? { error: dispatchRes.error } : {}) };
    }
  }
  const nextCount = currentCount + 1;
  await persistResumeStateForKind(sql, DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND, { counterKey, scopeKey, prevPayload, prevCountByScope, prevByScope, nextCount, safeMax, remainingDue, todayUtcIso: resolvedUtcDate, nowMs });
  return {
    ...base, needs_phase1a_resume: true, phase1a_resume_dispatched: !useInDagResume,
    remaining_phase1a_due: remainingDue, resume_count: nextCount,
    reason: useInDagResume ? 'in_dag_phase1a_resume_requested' : 'dispatched_phase1a_resume'
  };
}
