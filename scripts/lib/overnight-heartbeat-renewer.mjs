/**
 * scripts/lib/overnight-heartbeat-renewer.mjs
 *
 * Single SSOT periodic overnight stage heartbeat renewer for `runFleetLifecycle` (`<= 180 NL`, 0 SCCs):
 *   - Bounded strictly to leader worker slot (`workerIndex === 0`) so 20-shard matrices never stampede
 *     the single `trends_cache` (`overnight_state` / `active_stage`) row.
 *   - Supports both persistent `sql` fleet workers and short-lived `withSqlFn` workers
 *     (`taxonomy-harvester-shard`).
 *   - Unref'd interval timer, single-flight guarded, unconditionally stopped on exit/error/abort.
 *   - Non-fatal on transient DB/bridge errors while capturing and rethrowing `isFatalPgSqlError`.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import {
  OVERNIGHT_HEARTBEAT_TTL_MS,
  OVERNIGHT_STAGE_WORKFLOWS,
  writeOvernightStageHeartbeat
} from '../../src/modules/overnight/overnight-state-store.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';

const DEFAULT_OVERNIGHT_HEARTBEAT_RENEW_INTERVAL_MS = 180_000;
const MIN_RENEW_INTERVAL_MS = 10;
const MAX_RENEW_INTERVAL_MS = 300_000;

function resolveOvernightStageForTask(taskName) {
  const clean = String(taskName || '').trim().toLowerCase();
  if (!clean || clean === 'overnight-digest' || clean === 'overnight-preflight') return null;
  if (clean === 'keyword-velocity' || clean.startsWith('keyword-fleet')) return 'daily_pulse';
  if (clean === 'creator-velocity' || clean.startsWith('creator-fleet')) return 'creator_sync';
  if (clean === 'taxonomy-harvester' || clean.startsWith('taxonomy-harvester-')) return 'taxonomy_harvester';
  if (clean === 'creator-profile-metrics' || clean.startsWith('creator-profile-metrics-')) return 'creator_profile_metrics';
  if (clean === 'domain-enrich' || clean.startsWith('domain-enrich-')) return 'domain_intelligence';
  if (clean === 'maintenance-retention') return 'maintenance_retention';
  return null;
}

function shouldRunImmediateRenewal(taskName, hasShortSqlRunner) {
  if (hasShortSqlRunner) return false;
  const clean = String(taskName || '').trim().toLowerCase();
  if (!clean) return false;
  if (
    clean.endsWith('-dispatch') ||
    clean.endsWith('-plan') ||
    clean.endsWith('-stage0') ||
    clean === 'maintenance-retention'
  ) {
    return false;
  }
  return true;
}

function normalizeWorkspaceScope(rawScope, env) {
  const candidate = rawScope !== undefined && rawScope !== null ? rawScope : env?.WORKSPACE_ID;
  const clean = String(candidate ?? 'all').trim();
  return clean || 'all';
}

function createNoopRenewerHandle(reason) {
  return {
    active: false,
    reason,
    stage: null,
    renewNow: async () => null,
    stop: async () => {},
    getFatalError: () => null,
    getStats: () => ({ renewals: 0, failures: 0, active: false, reason })
  };
}

function startOvernightHeartbeatRenewer({
  taskName = '',
  stage = null,
  workflow = null,
  triggerSource = null,
  workspaceScope = null,
  githubRunId = undefined,
  workerIndex = 0,
  sql = null,
  withSqlFn = null,
  signal = null,
  env = process.env,
  intervalMs = DEFAULT_OVERNIGHT_HEARTBEAT_RENEW_INTERVAL_MS,
  ttlMs = OVERNIGHT_HEARTBEAT_TTL_MS,
  immediate = undefined,
  nowFn = Date.now,
  writeHeartbeatFn = writeOvernightStageHeartbeat,
  onFatalError = null
} = {}) {
  const effTrigger = (String(triggerSource ?? '').trim() || String(env?.TRIGGER_SOURCE ?? '').trim()).toLowerCase();
  if (effTrigger !== 'overnight') return createNoopRenewerHandle('non_overnight_trigger');

  const safeWorkerIndex = Number.isInteger(Number(workerIndex)) ? Number(workerIndex) : 0;
  if (safeWorkerIndex !== 0) return createNoopRenewerHandle('non_leader_worker');

  const resolvedStage = String(stage || resolveOvernightStageForTask(taskName) || '').trim().toLowerCase();
  if (!resolvedStage) return createNoopRenewerHandle('unmapped_task');

  const hasShortSqlRunner = typeof withSqlFn === 'function';
  const hasDirectSql = typeof sql === 'function';
  if (!hasShortSqlRunner && !hasDirectSql) return createNoopRenewerHandle('db_unavailable');
  if (signal?.aborted) return createNoopRenewerHandle('already_aborted');

  const resolvedWorkflow = workflow || OVERNIGHT_STAGE_WORKFLOWS[resolvedStage] || null;
  const resolvedScope = normalizeWorkspaceScope(workspaceScope, env);
  const resolvedRunId = githubRunId !== undefined
    ? (githubRunId ? String(githubRunId).trim() || null : null)
    : (String(env?.GITHUB_RUN_ID || '').trim() || null);
  const getNowMs = typeof nowFn === 'function' ? nowFn : Date.now;
  const startedAtIso = new Date(getNowMs()).toISOString();
  const rawInterval = Number(intervalMs);
  const safeIntervalMs = Number.isFinite(rawInterval)
    ? Math.max(MIN_RENEW_INTERVAL_MS, Math.min(MAX_RENEW_INTERVAL_MS, Math.floor(rawInterval)))
    : DEFAULT_OVERNIGHT_HEARTBEAT_RENEW_INTERVAL_MS;
  const runImmediate = immediate !== undefined ? Boolean(immediate) : shouldRunImmediateRenewal(taskName, hasShortSqlRunner);

  let stopped = false;
  let timer = null;
  let inFlight = null;
  let fatalError = null;
  let renewals = 0;
  let failures = 0;

  const clearTimerOnly = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const executeSingleRenewal = async () => {
    if (stopped || signal?.aborted) return null;
    const runWrite = (dbSql) => writeHeartbeatFn(dbSql, {
      stage: resolvedStage,
      workflow: resolvedWorkflow,
      workspaceScope: resolvedScope,
      githubRunId: resolvedRunId,
      startedAt: startedAtIso,
      ttlMs,
      nowMs: getNowMs()
    });
    const res = hasShortSqlRunner ? await withSqlFn(runWrite) : await runWrite(sql);
    if (res) renewals += 1;
    else failures += 1;
    return res;
  };

  const runTick = (rethrowFatal) => {
    if (stopped || signal?.aborted || inFlight) return inFlight || Promise.resolve(null);
    const p = (async () => {
      try {
        return await executeSingleRenewal();
      } catch (err) {
        failures += 1;
        if (isFatalPgSqlError(err)) {
          fatalError = err;
          stopped = true;
          clearTimerOnly();
          if (typeof onFatalError === 'function') {
            try { onFatalError(err); } catch (_) {}
          }
          if (rethrowFatal) throw err;
          return null;
        }
        console.warn(
          `[overnight-heartbeat] Non-fatal renewal warning (stage=${resolvedStage}):`,
          redactSecrets(err?.message || String(err))
        );
        return null;
      } finally {
        if (inFlight === p) inFlight = null;
      }
    })();
    inFlight = p;
    return p;
  };

  const onAbort = () => {
    stopped = true;
    clearTimerOnly();
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });

  timer = setInterval(() => {
    runTick(false);
  }, safeIntervalMs);
  timer.unref?.();

  if (runImmediate) {
    runTick(false);
  }

  return {
    active: true,
    reason: 'active',
    stage: resolvedStage,
    renewNow: () => runTick(true),
    stop: async () => {
      stopped = true;
      clearTimerOnly();
      signal?.removeEventListener?.('abort', onAbort);
      if (inFlight) {
        try { await inFlight; } catch (_) {}
      }
    },
    getFatalError: () => fatalError,
    getStats: () => ({ renewals, failures, active: !stopped && timer !== null, stage: resolvedStage })
  };
}

export function startLifecycleOvernightHeartbeat({
  taskName,
  isTestEnv,
  options = {},
  workerIndex = 0,
  sql = null,
  abortController
} = {}) {
  const raw = options?.overnightHeartbeat;
  const hbOpts = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  const enabled = hbOpts?.enabled !== undefined ? Boolean(hbOpts.enabled) : (!isTestEnv && raw !== false);
  if (!enabled) return null;
  const stage = hbOpts?.stage || resolveOvernightStageForTask(taskName);
  if (!stage) return null;
  return startOvernightHeartbeatRenewer({
    taskName,
    stage,
    workflow: hbOpts?.workflow ?? null,
    triggerSource: hbOpts?.triggerSource ?? null,
    workspaceScope: hbOpts?.workspaceScope ?? null,
    githubRunId: hbOpts?.githubRunId,
    workerIndex,
    sql,
    withSqlFn: hbOpts?.withSqlFn ?? null,
    signal: abortController?.signal ?? null,
    env: hbOpts?.env || options?.env || process.env,
    intervalMs: hbOpts?.intervalMs ?? DEFAULT_OVERNIGHT_HEARTBEAT_RENEW_INTERVAL_MS,
    ttlMs: hbOpts?.ttlMs,
    immediate: hbOpts?.immediate,
    nowFn: hbOpts?.nowFn,
    writeHeartbeatFn: hbOpts?.writeHeartbeatFn,
    onFatalError: (fatalErr) => {
      if (abortController && !abortController.signal.aborted) abortController.abort(fatalErr);
    }
  });
}

export {
  DEFAULT_OVERNIGHT_HEARTBEAT_RENEW_INTERVAL_MS as OVERNIGHT_HEARTBEAT_RENEW_INTERVAL_MSForTest,
  resolveOvernightStageForTask as resolveOvernightStageForTaskForTest,
  startOvernightHeartbeatRenewer as startOvernightHeartbeatRenewerForTest
};
