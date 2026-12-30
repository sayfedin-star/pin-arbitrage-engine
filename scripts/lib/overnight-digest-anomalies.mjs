/**
 * scripts/lib/overnight-digest-anomalies.mjs
 *
 * Extracted Stage 8 Overnight Digest anomaly evaluator & fail-closed gate (`<= 225/418 NL`, 0 SCCs).
 */

import { clampInt } from './fleet-matrix.mjs';
import { formatBytes, parseTerminalStage1AEnvSignals } from './overnight-digest-telemetry.mjs';

export const DEFAULT_CRON_DRIFT_WARN_MINUTES = 60;
export const DEFAULT_COOKIE_DAILY_WARN_THRESHOLD = 4000;
export const DEFAULT_DB_GROWTH_WARN_PCT = 20;
export const DEFAULT_DB_GROWTH_WARN_BYTES = 50 * 1024 * 1024;
export const DEFAULT_PHASE1A_AUTH_DEGRADED_RATIO = 0.25;
export const DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_COUNT = 10;
export const DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_MIN_RATIO = 0.95;
export const DEFAULT_PHASE1B_REMAINING_DUE_CRITICAL_THRESHOLD = 25;

export const shouldFailClosedOvernightDigest = (digest) => Boolean(digest && digest.severity === 'critical');
const toNonNegInt = (v) => (typeof v === 'boolean' ? 0 : (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.trunc(Number(v)) : 0));

function parseExplicitNonNegIntOrNull(val) {
  if (val === undefined || val === null || typeof val === 'boolean') return null;
  if (typeof val === 'number') return Number.isSafeInteger(val) && val >= 0 ? val : null;
  const t = String(val).trim();
  return /^\d+$/.test(t) && Number.isSafeInteger(Number(t)) ? Number(t) : null;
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
  const dailyPulseStage = stages.find((s) => s.id === 'daily-pulse');
  const stage1ActiveExpected = !preflightFailed && !anyStageCancelled && dailyPulseStage?.result !== 'skipped' && dailyPulseStage?.result !== 'cancelled';

  const p1b = telemetry?.phase1b || {};
  const [pidgetsDeferredCount, remainingDueCount, terminalNeedsResume] = [toNonNegInt(p1b.pidgets_deferred), toNonNegInt(p1b.remaining_due), p1b.terminal_needs_resume === true];
  const pass2RecoveredByPass3 = stages.some((s) => s.id === 'phase1b-pass3' && s.result === 'success') && pidgetsDeferredCount === 0 && !terminalNeedsResume;

  for (const st of stages) {
    if (st.id === 'kickoff-tail') continue;
    if (st.result === 'failure') {
      if (st.id === 'phase1b-pass2' && pass2RecoveredByPass3) {
        anomalies.push({ code: 'stage_recovered', severity: 'warning', stage: st.id, recovered_by: 'phase1b-pass3', message: `${st.label} failed but was recovered by Stage 1 (Pass 3) - Phase 1B Final Resume` });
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
  const [wsArmed, wsConsecutiveMisses] = [wsState.armed === true, toNonNegInt(wsState.consecutive_misses)];
  if (triggerOrigin === 'github_schedule') {
    const wsSeverity = wsConsecutiveMisses >= 2 ? 'critical' : 'warning';
    anomalies.push({
      code: 'wake_shield_missed_rescue', severity: wsSeverity, trigger_origin: triggerOrigin, armed: wsArmed, consecutive_misses: wsConsecutiveMisses,
      message: wsSeverity === 'critical'
        ? `Wake-Shield 01:17 UTC cron missed ${wsConsecutiveMisses} consecutive night(s) (armed=${wsArmed}); rescued by GitHub backup schedule (03:17 UTC)`
        : 'Overnight train was rescued by GitHub backup schedule (03:17 UTC) after Wake-Shield 01:17 UTC cron missed'
    });
  }
  if (cd.scheduled_for_utc && typeof cd.drift_minutes === 'number' && cd.drift_minutes > cronDriftWarnMinutes) {
    anomalies.push({ code: 'cron_drift_high', severity: 'warning', drift_minutes: cd.drift_minutes, threshold_minutes: cronDriftWarnMinutes, message: `Cron start drifted +${cd.drift_minutes}m past ${cd.scheduled_for_utc} (threshold > ${cronDriftWarnMinutes}m)` });
  }

  const [softWallClockHit, totalTransientDeferred] = [p1b.soft_wall_clock_hit === true, toNonNegInt(p1b.total_transient_deferred)];
  if (pidgetsDeferredCount > 0 || terminalNeedsResume) {
    anomalies.push({
      code: 'pidgets_deferred', severity: 'critical', pidgets_deferred: pidgetsDeferredCount, latest_transient_deferred: Number(p1b.latest_transient_deferred || 0),
      remaining_due: remainingDueCount, terminal_needs_resume: terminalNeedsResume,
      message: `Phase 1B ended with unresolved Pidgets deferrals (${pidgetsDeferredCount} deferred pin(s), remaining_due=${remainingDueCount}${terminalNeedsResume ? ', terminal needs_resume=true' : ''})`
    });
  } else if (remainingDueCount > 0 && (softWallClockHit || totalTransientDeferred > 0 || remainingDueCount > DEFAULT_PHASE1B_REMAINING_DUE_CRITICAL_THRESHOLD)) {
    anomalies.push({
      code: 'phase1b_remaining_due', severity: remainingDueCount > DEFAULT_PHASE1B_REMAINING_DUE_CRITICAL_THRESHOLD ? 'critical' : 'warning',
      remaining_due: remainingDueCount, pidgets_deferred: 0, soft_wall_clock_hit: softWallClockHit, total_transient_deferred: totalTransientDeferred, terminal_needs_resume: false,
      message: `Phase 1B ended with ${remainingDueCount} non-deferred residual due pin(s) (0 Pidgets deferrals; critical threshold > ${DEFAULT_PHASE1B_REMAINING_DUE_CRITICAL_THRESHOLD})`
    });
  }

  const p1bBatches = telemetry?.phase1b_batches || {};
  const [curUnfinBatches, curUnfinPins, curSeedingInc, staleUnfinBatches, staleUnfinPins] = [
    toNonNegInt(p1bBatches.current_unfinished_batches), toNonNegInt(p1bBatches.current_unfinished_pins),
    toNonNegInt(p1bBatches.current_seeding_incomplete), toNonNegInt(p1bBatches.stale_unfinished_batches), toNonNegInt(p1bBatches.stale_unfinished_pins)
  ];
  if (stage1ActiveExpected && (curUnfinBatches > 0 || curSeedingInc > 0)) {
    anomalies.push({
      code: 'phase1b_orphaned_batches', severity: 'critical', current_unfinished_batches: curUnfinBatches, current_unfinished_pins: curUnfinPins,
      current_seeding_incomplete: curSeedingInc, current_run_keys: Array.isArray(p1bBatches.current_run_keys) ? p1bBatches.current_run_keys.slice(0, 5) : [],
      message: `Phase 1B left ${curUnfinBatches} unfinished current-train work batch(es) (${curUnfinPins} pin(s)${curSeedingInc > 0 ? `, seeding_incomplete=${curSeedingInc}` : ''})`
    });
  }
  if (staleUnfinBatches > 0) {
    anomalies.push({
      code: 'phase1b_stale_orphan_batches', severity: 'warning', stale_unfinished_batches: staleUnfinBatches, stale_unfinished_pins: staleUnfinPins,
      message: `Phase 1B work queue holds ${staleUnfinBatches} stale prior-train orphan batch(es) (${staleUnfinPins} pin(s)) awaiting retention cleanup`
    });
  }

  const s7 = telemetry?.stage7 || {};
  if (s7.result === 'cancelled') anomalies.push({ code: 'stage_cancelled', severity: 'warning', stage: 'kickoff-tail', message: 'Stage 7 - Kickoff Overnight Tail was cancelled' });
  const s7Expected = !preflightFailed && !anyStageCancelled && s7.result !== 'cancelled' && s7.result !== 'skipped';
  if ((s7Expected && (s7.result === 'failure' || s7.outcome_ok === false)) || Number(s7.error_count || 0) > 0) {
    anomalies.push({ code: 'stage7_error', severity: 'critical', result: s7.result, http_status: Number(s7.http_status || 0), tail_stage: s7.tail_stage || '', error_count: Number(s7.error_count || 0), message: `Stage 7 Tail Drain error (result=${s7.result}, http=${s7.http_status || 0}, errors=${s7.error_count || 0})` });
  } else if (s7Expected && s7.tail_stage === 'yielded_to_next_night') {
    anomalies.push({ code: 'stage7_yielded', severity: 'warning', result: s7.result, http_status: Number(s7.http_status || 0), tail_stage: s7.tail_stage, message: 'Stage 7 Tail Drain yielded to an active overnight stage heartbeat (dispatched=0)' });
  }

  const cp = telemetry?.cookie_pool || {};
  if (Number(cp.total_cookies || 0) > 0 && Number(cp.healthy_count || 0) === 0) {
    anomalies.push({ code: 'zero_healthy_cookies', severity: 'critical', total_cookies: Number(cp.total_cookies), cooldown_count: Number(cp.cooldown_count || 0), expired_count: Number(cp.expired_count || 0), message: `0/${cp.total_cookies} healthy Zone-A cookies available (cooldown=${cp.cooldown_count || 0}, expired=${cp.expired_count || 0})` });
  }
  if (Number(cp.max_cookie_daily_requests || 0) >= cookieDailyWarnThreshold) {
    anomalies.push({ code: 'cookie_daily_requests_high', severity: 'warning', max_cookie_daily_requests: Number(cp.max_cookie_daily_requests), threshold: cookieDailyWarnThreshold, message: `Single-cookie daily requests reached ${cp.max_cookie_daily_requests} (threshold >= ${cookieDailyWarnThreshold})` });
  }

  const p1a = telemetry?.phase1a_auth || {};
  const phase1aCoverageExpected = stage1ActiveExpected;
  const envP1a = parseTerminalStage1AEnvSignals(env);
  const terminalRemainingPhase1aDue = p1a.terminal_remaining_phase1a_due !== undefined ? parseExplicitNonNegIntOrNull(p1a.terminal_remaining_phase1a_due) : envP1a.terminalRemainingPhase1aDue;
  const terminalNeedsPhase1aResume = typeof p1a.terminal_needs_phase1a_resume === 'boolean' ? p1a.terminal_needs_phase1a_resume : envP1a.terminalNeedsPhase1aResume;
  const activeTotal = toNonNegInt(p1a.active_keywords_total);
  const rawActiveCrawled = activeTotal > 0 ? Math.min(activeTotal, toNonNegInt(p1a.active_crawled_today)) : 0;
  const baseUncrawled = activeTotal > 0
    ? (typeof p1a.uncrawled_keywords_today === 'number' && Number.isFinite(p1a.uncrawled_keywords_today) ? Math.min(activeTotal, toNonNegInt(p1a.uncrawled_keywords_today)) : Math.max(0, activeTotal - rawActiveCrawled))
    : toNonNegInt(p1a.uncrawled_keywords_today);
  const uncrawledToday = terminalRemainingPhase1aDue !== null ? Math.max(baseUncrawled, terminalRemainingPhase1aDue) : baseUncrawled;
  const activeCrawled = activeTotal > 0 ? Math.max(0, Math.min(rawActiveCrawled, activeTotal - uncrawledToday)) : 0;
  const coverageRatio = activeTotal > 0
    ? (terminalRemainingPhase1aDue !== null && uncrawledToday > baseUncrawled
      ? Math.round((Math.max(0, activeTotal - uncrawledToday) / activeTotal) * 10000) / 10000
      : (typeof p1a.coverage_ratio === 'number' && Number.isFinite(p1a.coverage_ratio) ? Math.min(1, Math.max(0, p1a.coverage_ratio)) : Math.round((activeCrawled / activeTotal) * 10000) / 10000))
    : 1;
  const strandedLeases = toNonNegInt(p1a.stranded_leases_count);

  if (phase1aCoverageExpected) {
    if (uncrawledToday > 0 || terminalNeedsPhase1aResume) {
      const covSeverity = (uncrawledToday >= DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_COUNT || coverageRatio < DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_MIN_RATIO || terminalNeedsPhase1aResume) ? 'critical' : 'warning';
      anomalies.push({
        code: 'phase1a_incomplete_coverage', severity: covSeverity, active_keywords_total: activeTotal, active_crawled_today: activeCrawled,
        uncrawled_keywords_today: uncrawledToday, coverage_ratio: coverageRatio, stranded_leases_count: strandedLeases,
        terminal_remaining_phase1a_due: terminalRemainingPhase1aDue, terminal_needs_phase1a_resume: terminalNeedsPhase1aResume,
        message: `Phase 1A active keyword coverage incomplete (${activeCrawled}/${activeTotal} crawled / ${Math.round(coverageRatio * 1000) / 10}%, ${uncrawledToday} uncrawled${strandedLeases > 0 ? `, stranded_leases=${strandedLeases}` : ''}${terminalNeedsPhase1aResume ? ', terminal needs_phase1a_resume=true' : ''})`
      });
    }
    if (strandedLeases > 0) anomalies.push({ code: 'phase1a_stranded_leases', severity: 'warning', stranded_leases_count: strandedLeases, active_keywords_total: activeTotal, message: `Phase 1A left ${strandedLeases} stranded active keyword crawl lease(s) (expired/unreleased crawl_lease_token)` });
  }

  const aimdFloorLatchedCount = toNonNegInt(cp.aimd_floor_latched_count)
    || (cp.aimd_floor_latched_count === undefined && typeof cp.aimd_target_rps === 'number' && cp.aimd_target_rps <= 0.5 && Number(cp.backoff_strike_count ?? 0) === 0 ? 1 : 0);
  if (aimdFloorLatchedCount > 0) {
    const p1aInc = anomalies.some((a) => a.code === 'phase1a_incomplete_coverage');
    anomalies.push({
      code: 'cookie_aimd_floor_latched', severity: p1aInc ? 'critical' : 'warning',
      aimd_floor_latched_count: aimdFloorLatchedCount, min_aimd_target_rps: cp.min_aimd_target_rps ?? null, phase1a_incomplete_coverage: p1aInc,
      message: `${aimdFloorLatchedCount} healthy Zone-A cookie(s) latched at AIMD floor (aimd_target_rps <= 0.5, backoff_strike_count=0${p1aInc ? '; escalated to critical with phase1a_incomplete_coverage' : ''})`
    });
  }

  const hasPoolCookies = cp.enabled_cookies === undefined ? true : Number(cp.enabled_cookies || 0) > 0;
  const p1aWorkspaces = Array.isArray(p1a.workspaces) ? p1a.workspaces.filter((w) => Number(w?.enabled_cookies ?? p1a.enabled_cookies ?? 0) > 0) : [];
  const p1aCookieWsCount = Number(p1a.cookie_enabled_workspaces ?? p1aWorkspaces.length);
  const p1aEnabledCount = Number(p1a.enabled_cookies ?? (p1aCookieWsCount > 0 ? cp.enabled_cookies : 0) ?? 0);
  if (hasPoolCookies && p1aEnabledCount > 0 && p1aCookieWsCount > 0) {
    const overallP1a = calcPhase1ADegradation(p1a);
    const degradedWsIds = p1aWorkspaces.filter((w) => { const wm = calcPhase1ADegradation(w); return wm.crawled > 0 && (wm.clean === 0 || wm.ratio >= DEFAULT_PHASE1A_AUTH_DEGRADED_RATIO); }).map((w) => Number(w.workspace_id));
    const softBlockedToday = Number(p1a.soft_blocked_today || 0);
    const overallDegraded = overallP1a.crawled > 0 && (overallP1a.clean === 0 || overallP1a.ratio >= DEFAULT_PHASE1A_AUTH_DEGRADED_RATIO);
    const softBlockedWithTerminalDue = phase1aCoverageExpected && softBlockedToday > 0 && ((terminalRemainingPhase1aDue !== null && terminalRemainingPhase1aDue > 0) || terminalNeedsPhase1aResume);
    if (overallDegraded || degradedWsIds.length > 0 || softBlockedWithTerminalDue) {
      const hasIncomplete = phase1aCoverageExpected && (uncrawledToday > 0 || coverageRatio < DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_MIN_RATIO || (terminalRemainingPhase1aDue !== null && terminalRemainingPhase1aDue > 0) || terminalNeedsPhase1aResume);
      anomalies.push({
        code: 'phase1a_auth_degradation', severity: hasIncomplete ? 'critical' : 'warning',
        cookie_enabled_workspaces: p1aCookieWsCount, crawled_keywords_today: overallP1a.crawled, clean_auth_keywords_today: overallP1a.clean,
        soft_blocked_today: softBlockedToday, partial_today: Number(p1a.partial_today || 0), missing_auth_today: Number(p1a.missing_auth_today || 0),
        degraded_keywords_today: overallP1a.degraded, degraded_ratio: Math.round(overallP1a.ratio * 10000) / 10000, degraded_workspace_ids: degradedWsIds,
        message: `Phase 1A Auth-SERP degraded in cookie-enabled workspaces (${overallP1a.clean}/${overallP1a.crawled} clean Auth, ${overallP1a.degraded} degraded / ${Math.round(overallP1a.ratio * 1000) / 10}%, soft_blocked=${softBlockedToday}, partial=${Number(p1a.partial_today || 0)}, missing_auth=${Number(p1a.missing_auth_today || 0)}${degradedWsIds.length ? `, workspaces=[${degradedWsIds.join(',')}]` : ''})`
      });
    }
  }

  const db = telemetry?.database || {};
  if (db.previous_db_size_bytes !== null && Number(db.previous_db_size_bytes) > 0 && typeof db.db_size_delta_pct === 'number' && typeof db.db_size_delta_bytes === 'number' && db.db_size_delta_pct >= dbGrowthWarnPct && db.db_size_delta_bytes >= dbGrowthWarnBytes) {
    anomalies.push({ code: 'pg_db_size_spike', severity: 'warning', db_size_delta_bytes: db.db_size_delta_bytes, db_size_delta_pct: db.db_size_delta_pct, previous_utc_date: db.previous_utc_date, message: `PG16 DB grew +${formatBytes(db.db_size_delta_bytes)} (+${db.db_size_delta_pct}%) since ${db.previous_utc_date || 'previous digest'}` });
  }

  const severity = anomalies.some((a) => a.severity === 'critical') ? 'critical' : (anomalies.length > 0 ? 'warning' : 'ok');
  return {
    anomalies, severity,
    thresholds: {
      cron_drift_warn_minutes: cronDriftWarnMinutes, cookie_daily_warn_threshold: cookieDailyWarnThreshold,
      db_growth_warn_pct: dbGrowthWarnPct, db_growth_warn_bytes: dbGrowthWarnBytes,
      phase1a_auth_degraded_ratio: DEFAULT_PHASE1A_AUTH_DEGRADED_RATIO, phase1a_incomplete_critical_count: DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_COUNT,
      phase1a_incomplete_critical_min_coverage_ratio: DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_MIN_RATIO, phase1b_remaining_due_critical_threshold: DEFAULT_PHASE1B_REMAINING_DUE_CRITICAL_THRESHOLD
    }
  };
}
