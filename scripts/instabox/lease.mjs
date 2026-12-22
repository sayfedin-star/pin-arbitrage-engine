/**
 * scripts/instabox/lease.mjs
 *
 * Job-level InstaBox Activity-Lease lifecycle (`PUT` / `DELETE /activity-leases/{leaseId}`,
 * TTL strictly clamped to `[60, 3600]`) and high-level `wakeAndLease` / `recoverMachine` routines.
 */

import {
  INSTABOX_DEFAULTS,
  waitMs,
  clampLeaseTtlSeconds,
  normalizeLeaseId,
  generateLeaseId,
  buildAuthHeaders,
  parseRetryAfterSeconds,
  fetchInstaBoxJson,
  redactCapsuleSecrets,
  requireInstaboxMachineId
} from './http-client.mjs';
import { ensureInstaBoxMachineReady } from './lifecycle.mjs';


function extractLeaseHttpError(res, extraSecrets = []) {
  if (typeof res?.data?.error === 'string' && res.data.error.trim()) {
    return redactCapsuleSecrets(res.data.error.trim(), extraSecrets);
  }
  const nested = res?.data?.error?.message || res?.data?.error?.code || res?.data?.message || res?.error;
  const msg = (typeof nested === 'string' && nested.trim()) ? nested.trim() : `HTTP ${res?.status ?? 0}`;
  return redactCapsuleSecrets(msg, extraSecrets);
}

/**
 * Acquires a job-level InstaBox Activity Lease (`PUT /v1/machines/{id}/activity-leases/{leaseId}`).
 * TTL defaults to 3600s and is strictly clamped to `[60, 3600]`.
 * Lease identifiers strictly enforce InstaBox's `1..64` character ASCII contract.
 */
async function acquireActivityLease(opts = {}) {
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const apiKey = String(opts.apiKey ?? env.INSTABOX_API_KEY ?? env.IB_API_KEY ?? '').trim();
  const ttlSeconds = clampLeaseTtlSeconds(opts.ttlSeconds ?? env.INSTABOX_LEASE_TTL_SECONDS);
  if (!apiKey) {
    return { ok: true, active: false, skipped: true, machineId: null, leaseId: null, ttlSeconds, httpStatus: 0 };
  }

  const machineId = requireInstaboxMachineId(opts.machineId, env);
  const label = String(opts.label ?? opts.reason ?? env.INSTABOX_LEASE_LABEL ?? '').trim();
  const rawLeaseId = String(opts.leaseId ?? env.INSTABOX_LEASE_ID ?? '').trim();
  const leaseId = rawLeaseId
    ? normalizeLeaseId(rawLeaseId)
    : generateLeaseId({
        label: label || 'ci-job',
        githubRunId: opts.githubRunId ?? env.GITHUB_RUN_ID ?? '',
        pid: opts.pid ?? process.pid
      });

  const apiBaseUrl = String(opts.apiBaseUrl ?? env.INSTABOX_API_BASE_URL ?? INSTABOX_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : waitMs;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const retryOn429 = opts.retryOn429 !== false;
  const url = `${apiBaseUrl}/machines/${encodeURIComponent(machineId)}/activity-leases/${encodeURIComponent(leaseId)}`;
  // Official InstaBox OpenAPI 3.1 schema accepts ONLY integer ttlSeconds (no undeclared label property).
  const body = JSON.stringify({ ttlSeconds });
  const headers = buildAuthHeaders(apiKey, { 'Content-Type': 'application/json' });

  let res = await fetchInstaBoxJson(fetchImpl, url, { method: 'PUT', headers, body, timeoutMs: 10_000 });
  if (retryOn429 && res.status === 429) {
    const waitSec = Math.min(parseRetryAfterSeconds(res.retryAfterHeader, res.data, nowFn()) || 3, 60);
    await sleepFn(waitSec * 1000);
    res = await fetchInstaBoxJson(fetchImpl, url, { method: 'PUT', headers, body, timeoutMs: 10_000 });
  }

  const active = Boolean(res.ok && res.status === 200);
  const retryAfterSeconds = !active && res.status === 429
    ? parseRetryAfterSeconds(res.retryAfterHeader, res.data, nowFn())
    : null;
  return {
    ok: active,
    active,
    skipped: false,
    machineId,
    leaseId: active ? leaseId : null,
    ttlSeconds,
    httpStatus: res.status,
    ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
    error: active ? null : extractLeaseHttpError(res, [apiKey, opts.apiSecretKey ?? env.API_SECRET_KEY])
  };
}

/**
 * Lightweight fail-open `acquire-lease` CLI routine:
 * - Issues strictly 1 `PUT /v1/machines/{id}/activity-leases/{leaseId}` call (0 GET /machines, 0 /exec).
 * - Returns `active: true` and a non-empty `1..64` `leaseId` STRICTLY on HTTP 200.
 * - Fails open (`ok: true`, `active: false`, `leaseId: null`) on transient 429, 409, 5xx, or network timeout.
 */
export async function acquireLeaseBestEffort(opts = {}) {
  const res = await acquireActivityLease({ ...opts, retryOn429: false });
  if (res.skipped) {
    return {
      ok: true,
      subcommand: 'acquire-lease',
      active: false,
      skipped: true,
      reason: 'no_api_key',
      machineId: null,
      state: null,
      leaseId: null,
      ttlSeconds: res.ttlSeconds,
      httpStatus: 0,
      leaseAcquired: false,
      leaseError: null
    };
  }
  const active = res.active === true;
  const leaseError = active ? null : (res.error || `HTTP ${res.httpStatus}`);
  if (!active && opts.logger && typeof opts.logger.warn === 'function') {
    opts.logger.warn(`[instabox:acquire-lease] Best-effort lease not active for ${res.machineId} (http=${res.httpStatus}): ${leaseError}`);
  }
  return {
    ok: true,
    subcommand: 'acquire-lease',
    active,
    skipped: false,
    machineId: res.machineId,
    state: null,
    leaseId: active ? res.leaseId : null,
    ttlSeconds: res.ttlSeconds,
    httpStatus: res.httpStatus,
    ...(res.retryAfterSeconds ? { retryAfterSeconds: res.retryAfterSeconds } : {}),
    leaseAcquired: active,
    leaseError
  };
}

/**
 * Releases a job-level InstaBox Activity Lease (`DELETE /v1/machines/{id}/activity-leases/{leaseId}`).
 * Treats HTTP 200/204/404 as idempotently released.
 */
export async function releaseActivityLease(opts = {}) {
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const apiKey = String(opts.apiKey ?? env.INSTABOX_API_KEY ?? env.IB_API_KEY ?? '').trim();
  const rawLeaseId = String(opts.leaseId ?? env.INSTABOX_LEASE_ID ?? '').trim();
  const leaseId = rawLeaseId ? normalizeLeaseId(rawLeaseId) : '';

  if (!apiKey) {
    return {
      ok: true,
      subcommand: 'release-lease',
      released: false,
      skipped: true,
      reason: 'no_api_key',
      machineId: null,
      state: null,
      leaseId: leaseId || null,
      ttlSeconds: null,
      httpStatus: 0
    };
  }

  const machineId = requireInstaboxMachineId(opts.machineId, env);
  if (!leaseId) {
    return {
      ok: true,
      subcommand: 'release-lease',
      released: false,
      skipped: true,
      reason: 'no_lease_id',
      machineId,
      state: null,
      leaseId: null,
      ttlSeconds: null,
      httpStatus: 0
    };
  }

  const apiBaseUrl = String(opts.apiBaseUrl ?? env.INSTABOX_API_BASE_URL ?? INSTABOX_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : waitMs;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const url = `${apiBaseUrl}/machines/${encodeURIComponent(machineId)}/activity-leases/${encodeURIComponent(leaseId)}`;
  const headers = buildAuthHeaders(apiKey);

  let res = await fetchInstaBoxJson(fetchImpl, url, { method: 'DELETE', headers, timeoutMs: 10_000 });
  if (res.status === 429) {
    const waitSec = Math.min(parseRetryAfterSeconds(res.retryAfterHeader, res.data, nowFn()) || 3, 60);
    await sleepFn(waitSec * 1000);
    res = await fetchInstaBoxJson(fetchImpl, url, { method: 'DELETE', headers, timeoutMs: 10_000 });
  }

  const released = res.ok || res.status === 404;
  return {
    ok: released,
    subcommand: 'release-lease',
    released,
    skipped: false,
    machineId,
    state: null,
    leaseId,
    ttlSeconds: null,
    httpStatus: res.status,
    error: released ? null : extractLeaseHttpError(res, [apiKey, opts.apiSecretKey ?? env.API_SECRET_KEY])
  };
}

/**
 * Combined Stage-0 / job-level wake + PG16 readiness + activity-lease acquisition.
 */
export async function wakeAndLease(opts = {}) {
  const ready = await ensureInstaBoxMachineReady(opts);
  if (ready.skipped) {
    return {
      ok: true,
      subcommand: 'wake-and-lease',
      skipped: true,
      reason: ready.reason,
      machineId: null,
      state: null,
      leaseId: null,
      ttlSeconds: clampLeaseTtlSeconds(opts.ttlSeconds),
      leaseAcquired: false,
      leaseError: null
    };
  }
  const lease = await acquireActivityLease(opts);
  const leaseActive = lease.active === true;
  const leaseError = leaseActive ? null : (lease.error || `HTTP ${lease.httpStatus}`);
  if (!leaseActive && opts.logger && typeof opts.logger.warn === 'function') {
    opts.logger.warn(`[instabox] Activity lease was not acquired for ${ready.machineId} (http=${lease.httpStatus}): ${leaseError}`);
  }
  return {
    ok: true,
    subcommand: 'wake-and-lease',
    skipped: false,
    machineId: ready.machineId,
    state: ready.finalState,
    initialState: ready.initialState,
    wakeAction: ready.wakeAction,
    wokeMachine: ready.wokeMachine,
    wakeAttempts: ready.wakeAttempts,
    waitedTransitionPolls: ready.waitedTransitionPolls,
    cooldownWaitedSec: ready.cooldownWaitedSec,
    rateLimitWaits: ready.rateLimitWaits,
    conflictPolls: ready.conflictPolls,
    pgReady: ready.pgReady,
    pgProbeAttempts: ready.pgProbeAttempts,
    leaseId: leaseActive ? lease.leaseId : null,
    ttlSeconds: lease.ttlSeconds,
    leaseAcquired: leaseActive,
    leaseHttpStatus: lease.httpStatus,
    leaseError
  };
}

/**
 * Cold-boot / mid-run machine recovery (called via `node scripts/instabox/cli.mjs recover`):
 * - Applies shard-indexed staggered jitter & lightweight origin HTTP health pre-check (0 InstaBox API calls
 *   on follower shards once leader shard 0 wakes the VM).
 * - Acquires a fresh activity lease once wakeup readiness succeeds on the InstaBox wake path.
 */
export async function recoverMachine(opts = {}) {
  const ready = await ensureInstaBoxMachineReady({ ...opts, herdJitter: opts.herdJitter !== false });
  let leaseId = null;
  let ttlSeconds = null;
  let leaseAcquired = false;
  let leaseHttpStatus = 0;
  let leaseError = null;

  if (!ready.skipped && !ready.originPrecheckHealthy && !ready.originPostCooldownHealthy) {
    const lease = await acquireActivityLease({
      ...opts,
      label: opts.label || 'instabox-recover',
      retryOn429: false
    });
    leaseAcquired = lease.active === true;
    leaseId = leaseAcquired ? lease.leaseId : null;
    ttlSeconds = lease.ttlSeconds;
    leaseHttpStatus = lease.httpStatus;
    leaseError = leaseAcquired ? null : (lease.error || `HTTP ${lease.httpStatus}`);
    if (!leaseAcquired && opts.logger && typeof opts.logger.warn === 'function') {
      opts.logger.warn(`[instabox:recover] Post-recovery activity lease was not acquired for ${ready.machineId} (http=${lease.httpStatus}): ${leaseError}`);
    }
  }

  return {
    ok: true,
    subcommand: 'recover',
    skipped: ready.skipped,
    reason: ready.reason,
    machineId: ready.machineId,
    state: ready.finalState,
    initialState: ready.initialState,
    wakeAction: ready.wakeAction,
    wokeMachine: ready.wokeMachine,
    wakeAttempts: ready.wakeAttempts,
    liveProbeCount: ready.liveProbeCount,
    waitedTransitionPolls: ready.waitedTransitionPolls,
    cooldownWaitedSec: ready.cooldownWaitedSec,
    rateLimitWaits: ready.rateLimitWaits,
    conflictPolls: ready.conflictPolls,
    pgReady: ready.pgReady,
    pgProbeAttempts: ready.pgProbeAttempts,
    readinessSource: ready.readinessSource || null,
    originPrecheckHealthy: Boolean(ready.originPrecheckHealthy),
    originPostCooldownHealthy: Boolean(ready.originPostCooldownHealthy),
    originHealthProbeCount: ready.originHealthProbeCount || 0,
    staggerSleepsMs: ready.staggerSleepsMs || [],
    shardIndex: ready.shardIndex ?? null,
    leaseId,
    ttlSeconds,
    leaseAcquired,
    leaseHttpStatus,
    leaseError
  };
}
