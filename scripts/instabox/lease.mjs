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
  fetchInstaBoxJson
} from './http-client.mjs';
import { ensureInstaBoxMachineReady } from './lifecycle.mjs';

function extractLeaseHttpError(res) {
  if (typeof res?.data?.error === 'string' && res.data.error.trim()) return res.data.error.trim();
  const nested = res?.data?.error?.message || res?.data?.error?.code || res?.data?.message || res?.error;
  return (typeof nested === 'string' && nested.trim()) ? nested.trim() : `HTTP ${res?.status ?? 0}`;
}

/**
 * Acquires a job-level InstaBox Activity Lease (`PUT /v1/machines/{id}/activity-leases/{leaseId}`).
 * TTL defaults to 3600s and is strictly clamped to `[60, 3600]`.
 * Lease identifiers strictly enforce InstaBox's `1..64` character ASCII contract.
 */
export async function acquireActivityLease(opts = {}) {
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const apiKey = String(opts.apiKey ?? env.INSTABOX_API_KEY ?? env.IB_API_KEY ?? '').trim();
  const machineId = String(opts.machineId ?? env.INSTABOX_MACHINE_ID ?? env.IB_MACHINE_ID ?? '').trim() || INSTABOX_DEFAULTS.defaultMachineId;
  const ttlSeconds = clampLeaseTtlSeconds(opts.ttlSeconds ?? env.INSTABOX_LEASE_TTL_SECONDS);
  const label = String(opts.label ?? opts.reason ?? env.INSTABOX_LEASE_LABEL ?? '').trim();
  const rawLeaseId = String(opts.leaseId ?? env.INSTABOX_LEASE_ID ?? '').trim();
  const leaseId = rawLeaseId
    ? normalizeLeaseId(rawLeaseId)
    : generateLeaseId({
        label: label || 'ci-job',
        githubRunId: opts.githubRunId ?? env.GITHUB_RUN_ID ?? '',
        pid: opts.pid ?? process.pid
      });

  if (!apiKey) {
    return { ok: true, active: false, skipped: true, machineId: null, leaseId: null, ttlSeconds, httpStatus: 0 };
  }

  const apiBaseUrl = String(opts.apiBaseUrl ?? env.INSTABOX_API_BASE_URL ?? INSTABOX_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : waitMs;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const url = `${apiBaseUrl}/machines/${encodeURIComponent(machineId)}/activity-leases/${encodeURIComponent(leaseId)}`;
  const body = JSON.stringify({ ttlSeconds, ...(label ? { label } : {}) });
  const headers = buildAuthHeaders(apiKey, { 'Content-Type': 'application/json' });

  let res = await fetchInstaBoxJson(fetchImpl, url, { method: 'PUT', headers, body, timeoutMs: 10_000 });
  if (res.status === 429) {
    const waitSec = Math.min(parseRetryAfterSeconds(res.retryAfterHeader, res.data, nowFn()) || 3, 60);
    await sleepFn(waitSec * 1000);
    res = await fetchInstaBoxJson(fetchImpl, url, { method: 'PUT', headers, body, timeoutMs: 10_000 });
  }

  return {
    ok: res.ok,
    active: res.ok,
    skipped: false,
    machineId,
    leaseId,
    ttlSeconds,
    httpStatus: res.status,
    error: res.ok ? null : extractLeaseHttpError(res)
  };
}

/**
 * Releases a job-level InstaBox Activity Lease (`DELETE /v1/machines/{id}/activity-leases/{leaseId}`).
 * Treats HTTP 200/204/404 as idempotently released.
 */
export async function releaseActivityLease(opts = {}) {
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const apiKey = String(opts.apiKey ?? env.INSTABOX_API_KEY ?? env.IB_API_KEY ?? '').trim();
  const machineId = String(opts.machineId ?? env.INSTABOX_MACHINE_ID ?? env.IB_MACHINE_ID ?? '').trim() || INSTABOX_DEFAULTS.defaultMachineId;
  const rawLeaseId = String(opts.leaseId ?? env.INSTABOX_LEASE_ID ?? '').trim();
  const leaseId = rawLeaseId ? normalizeLeaseId(rawLeaseId) : '';

  if (!apiKey || !leaseId) {
    return {
      ok: true,
      subcommand: 'release-lease',
      released: false,
      skipped: true,
      reason: !apiKey ? 'no_api_key' : 'no_lease_id',
      machineId: apiKey ? machineId : null,
      state: null,
      leaseId: leaseId || null,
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
    error: released ? null : extractLeaseHttpError(res)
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
 * Cold-boot / mid-run machine recovery (called via `node scripts/instabox/cli.mjs recover`).
 */
export async function recoverMachine(opts = {}) {
  const ready = await ensureInstaBoxMachineReady(opts);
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
    waitedTransitionPolls: ready.waitedTransitionPolls,
    cooldownWaitedSec: ready.cooldownWaitedSec,
    rateLimitWaits: ready.rateLimitWaits,
    conflictPolls: ready.conflictPolls,
    pgReady: ready.pgReady,
    pgProbeAttempts: ready.pgProbeAttempts,
    leaseId: null,
    ttlSeconds: null
  };
}
