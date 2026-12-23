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
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { cancelResponseBody, readBoundedResponseText } from '../../src/lib/bounded-response.mjs';
import { assertSafeAuthenticatedUrl } from '../../src/lib/safe-callback-url.mjs';
import { activeVelocityCampaignFilterSql, trackedCreatorPinWatchlistGuardSql } from '../../src/lib/sql-guards.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

const DAILY_PULSE_MANIFEST_CACHE_KIND = 'daily_pulse_manifest';
const DAILY_PULSE_RESUME_CACHE_KIND = 'daily_pulse_resume_count';
const MAX_DAILY_PULSE_RESUMES = 2;
const RETRYABLE_HTTP_STATUSES = new Set([0, 502, 503, 504]);

function normalizePositiveIdList(ids) {
  return Array.from(new Set(
    (Array.isArray(ids) ? ids : []).map(toPositiveIntOrNull).filter((n) => n !== null)
  )).sort((a, b) => a - b);
}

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
  if (matchedTop) { delete next.last_remaining_due; delete next.remaining_due; }
  await sql`
    UPDATE trends_cache SET payload = ${jsonbParam(sql, next)}, updated_at = NOW()
    WHERE cache_kind = ${DAILY_PULSE_RESUME_CACHE_KIND} AND country = 'GL' AND filter_key = ${counterKey};
  `;
}

/**
 * Unified 6-pool due velocity pin counter SSOT shared by Stage 0 `dispatch` and Stage 2 `consolidate`.
 * Enforces `liveMasterPinPredicateSql`, same-day UTC staleness & `hydration_attempted_utc` exclusion,
 * `keyword_ignored_pins`, and strictly folder-scoped `campaign_dismissed_pins` exclusion.
 */
export async function countDueVelocityPins(sql, {
  todayUtcIso = new Date().toISOString().slice(0, 10),
  workspaceId = null,
  folderId = null,
  targetKeyword = '',
  intakeBatchId = '',
  velocityKeywordIds = [],
  forceRefresh = false
} = {}) {
  if (typeof sql !== 'function') return 0;
  const cleanDay = /^\d{4}-\d{2}-\d{2}$/.test(String(todayUtcIso || ''))
    ? String(todayUtcIso)
    : new Date().toISOString().slice(0, 10);
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const dueCondSql = forceRefresh
    ? sql``
    : sql`AND (ump.is_hydrated = FALSE OR ump.save_count IS NULL OR ump.last_scraped_at IS NULL OR (ump.last_scraped_at AT TIME ZONE 'UTC')::date < ${cleanDay}::date) AND COALESCE(ump.metadata->>'hydration_attempted_utc', '') <> ${cleanDay}`;
  const notIgnoredSql = sql`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;
  const ctpNotDismissedSql = sql`NOT EXISTS (SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp.workspace_id = ctp.workspace_id AND cdp.folder_id = ctp.folder_id AND cdp.pin_id = ctp.pin_id)`;
  const wnpNotDismissedSql = sql`(wnp.folder_id IS NULL OR NOT EXISTS (SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp.workspace_id = wnp.workspace_id AND cdp.folder_id = wnp.folder_id AND cdp.pin_id = wnp.pin_id))`;
  const wid = toPositiveIntOrNull(workspaceId);
  const fid = toPositiveIntOrNull(folderId);
  const kwIds = normalizePositiveIdList(velocityKeywordIds);
  const isTargetedRun = Boolean(String(intakeBatchId || '').trim() || String(targetKeyword || '').trim());
  const readRemaining = (rows) => Math.max(0, Number(rows?.[0]?.remaining ?? rows?.[0]?.total ?? rows?.[0]?.cnt ?? 0));

  if (fid !== null) {
    const folderKwFilterSql = (isTargetedRun && kwIds.length > 0) ? sql`AND ksp.keyword_id = ANY(${kwIds}::int[])` : sql``;
    const folderStandaloneSql = !isTargetedRun
      ? sql`
          UNION
          SELECT ctp.pin_id FROM campaign_tracked_pins ctp
          JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
          WHERE ctp.folder_id = ${fid} AND ctp.is_active = TRUE AND ctp.pin_id ~ '^[0-9]{10,30}$'
            AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid}) AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
            AND ${ctpNotDismissedSql}
          UNION
          SELECT wnp.pin_id FROM workspace_newborn_pins wnp
          JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
          WHERE wnp.folder_id = ${fid} AND wnp.stage IN ('discovered', 'watchlist', 'promoted') AND wnp.pin_id ~ '^[0-9]{10,30}$'
            AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid}) AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
            AND ${wnpNotDismissedSql}`
      : sql``;
    const rows = await sql`
      SELECT COUNT(DISTINCT pool_pins.pin_id)::int AS remaining
      FROM (
        SELECT ksp.pin_id FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
        WHERE kfi.folder_id = ${fid} AND (${wid}::int IS NULL OR kfi.workspace_id = ${wid})
          AND kfi.is_active = TRUE AND ${activeVelocityCampaignFilterSql(sql, 'kf')} ${folderKwFilterSql} AND ${notIgnoredSql}
        ${folderStandaloneSql}
      ) pool_pins
      JOIN universal_master_pins ump ON ump.pin_id = pool_pins.pin_id
      WHERE ${liveUmpSql} ${dueCondSql};`;
    return readRemaining(rows);
  }

  if (isTargetedRun) {
    if (kwIds.length === 0) return 0;
    const rows = await sql`
      SELECT COUNT(DISTINCT ksp.pin_id)::int AS remaining
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.keyword_id = ANY(${kwIds}::int[]) AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
        AND ${notIgnoredSql} AND ${liveUmpSql} ${dueCondSql};`;
    return readRemaining(rows);
  }

  // Global / workspace sweep: count across ALL 6 active pin pools with consistent notAttemptedTodaySql
  const serpPoolSql = kwIds.length > 0
    ? sql`SELECT ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.keyword_id = ANY(${kwIds}::int[]) AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid}) AND ${notIgnoredSql} UNION`
    : sql``;
  const rows = await sql`
    SELECT COUNT(DISTINCT pool_pins.pin_id)::int AS remaining
    FROM (
      ${serpPoolSql}
      SELECT ctp.pin_id FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
      WHERE ctp.is_active = TRUE AND ctp.pin_id ~ '^[0-9]{10,30}$'
        AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid}) AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
        AND ${ctpNotDismissedSql}
      UNION
      SELECT ww.entity_key AS pin_id FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.entity_type = 'pin' AND ww.is_paused = FALSE AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
        AND ww.entity_key ~ '^[0-9]{10,30}$' AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})
      UNION
      SELECT wnp.pin_id FROM workspace_newborn_pins wnp
      LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
      WHERE wnp.stage IN ('discovered', 'watchlist', 'promoted') AND wnp.pin_id ~ '^[0-9]{10,30}$'
        AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
        AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(sql, 'kf')})
        AND ${wnpNotDismissedSql}
      UNION
      SELECT wctp.pin_id FROM public.workspace_creator_tracked_pins wctp
      INNER JOIN public.competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.is_active = TRUE AND wctp.pin_id ~ '^[0-9]{10,30}$'
        AND (${wid}::int IS NULL OR wctp.workspace_id = ${wid})
        AND ${trackedCreatorPinWatchlistGuardSql(sql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
      UNION
      SELECT cbp.pin_id FROM competitor_board_pins cbp
      JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
      JOIN workspace_watchlist ww ON ww.entity_type = 'creator' AND ww.entity_key = cp.username
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.is_paused = FALSE AND ww.sweep_mode = 'full_sweep' AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
        AND cbp.pin_id ~ '^[0-9]{10,30}$' AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})
    ) pool_pins
    JOIN universal_master_pins ump ON ump.pin_id = pool_pins.pin_id
    WHERE ${liveUmpSql} ${dueCondSql};`;
  return readRemaining(rows);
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
  triggerSource = '', inDagResume = undefined,
  workspaceId = null, folderId = null, targetKeyword = '', intakeBatchId = '', velocityKeywordIds = [],
  maxResumes = MAX_DAILY_PULSE_RESUMES, nowMs = Date.now(), fetchImpl = null, sleepImpl = undefined
} = {}) {
  const safeMax = Math.max(1, Math.min(5, Math.floor(Number(maxResumes) || MAX_DAILY_PULSE_RESUMES)));
  const todayUtcIso = new Date(nowMs).toISOString().slice(0, 10);
  const counterKey = buildDailyPulseResumeCounterKey(todayUtcIso);
  const scopeKey = buildDailyPulseResumeScopeKey({ workspaceId, folderId, targetKeyword, intakeBatchId });
  const base = {
    counter_key: counterKey, scope_key: scopeKey, needs_resume: false, resume_dispatched: false,
    resume_count: 0, max_resumes: safeMax, remaining_due: 0, transient_deferred_count: 0, capped: false
  };
  if (typeof sql !== 'function') return { ...base, reason: 'db_unavailable' };
  const stage1bResult = String(env?.STAGE1B_RESULT || '').trim().toLowerCase();
  if (stage1bResult === 'skipped' || stage1bResult === 'cancelled') {
    return { ...base, reason: `stage1b_${stage1bResult}` };
  }

  let remainingDue = 0;
  try {
    remainingDue = await countDueVelocityPins(sql, {
      todayUtcIso, workspaceId, folderId, targetKeyword, intakeBatchId, velocityKeywordIds
    });
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[daily-pulse-resume] Remaining pin check warning:', redactSecrets(err?.message || String(err)));
    return { ...base, reason: 'remaining_check_failed' };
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
    return { ...baseWithSignals, remaining_due: remainingDue, resume_count: currentCount, capped: true, reason: 'max_resumes_reached' };
  }

  const rawPrevRemaining = Object.prototype.hasOwnProperty.call(prevByScope, scopeKey)
    ? prevByScope[scopeKey]
    : (!hasScopedRemaining && sameScopeOrUnscoped ? (prevPayload.last_remaining_due ?? prevPayload.remaining_due) : undefined);
  const prevRemainingDue = (rawPrevRemaining !== undefined && rawPrevRemaining !== null && Number.isFinite(Number(rawPrevRemaining)))
    ? Math.max(0, Math.trunc(Number(rawPrevRemaining)))
    : null;
  if (prevRemainingDue !== null && remainingDue >= prevRemainingDue) {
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
  return {
    ...baseWithSignals,
    needs_resume: true,
    resume_dispatched: !useInDagResume,
    remaining_due: remainingDue,
    resume_count: nextCount,
    reason: useInDagResume ? 'in_dag_resume_requested' : 'dispatched_phase1b_resume'
  };
}
