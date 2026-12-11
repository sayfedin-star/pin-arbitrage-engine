/**
 * Unified Fleet Runner & CLI Lifecycle Engine (scripts/lib/fleet-runner.mjs)
 *
 * Centralizes:
 * 1. .env loading via native Node.js `process.loadEnvFile()` (`./fleet-lease-and-http.mjs`)
 * 2. Undici keep-alive HTTP dispatcher bootstrap (`./fleet-lease-and-http.mjs`)
 * 3. InstaBox Activity Lease acquisition, renewal & teardown (`./fleet-lease-and-http.mjs`)
 * 4. `runFleetLifecycle(taskName, async ({ sql, lease }) => ...)` guaranteeing `lease.stop()`
 *    and `sql.end({ timeout: 3 })` in `finally` on both success and uncaught errors
 * 5. Deterministic modulo partition & dynamic shard helpers
 * 6. GitHub Actions outputs, step summaries, CLI flag parsing, and progress bars
 */

import { sleepAbortable } from '../../src/utils.mjs';
import { createSqlClient } from '../../src/db/client.mjs';
import { closeSafeExternalFetch } from '../../src/lib/net-guard.mjs';
import {
  loadDotEnvIfPresent,
  bootstrapUndiciKeepAliveDispatcher,
  startInstaBoxActivityLease
} from './fleet-lease-and-http.mjs';
import {
  DEFAULT_FLEET_WORKER_TOTAL,
  COMPACT_MATRIX_BYTE_THRESHOLD,
  shouldUseCompactMatrix,
  serializeFleetMatrixJson,
  resolveWorkerPartition,
  resolveDynamicFleetWorkerCount,
  writeGitHubOutput,
  appendStepSummary,
  renderProgressBar,
  parseCliFlags,
  parseOptionalWorkspaceId
} from './fleet-matrix.mjs';

export {
  loadDotEnvIfPresent,
  bootstrapUndiciKeepAliveDispatcher,
  startInstaBoxActivityLease,
  DEFAULT_FLEET_WORKER_TOTAL,
  COMPACT_MATRIX_BYTE_THRESHOLD,
  shouldUseCompactMatrix,
  serializeFleetMatrixJson,
  resolveWorkerPartition,
  resolveDynamicFleetWorkerCount,
  writeGitHubOutput,
  appendStepSummary,
  renderProgressBar,
  parseCliFlags,
  parseOptionalWorkspaceId
};

/**
 * Executes a CLI / Fleet task inside a hardened lifecycle wrapper that guarantees
 * `await lease.stop()` and `await sql.end({ timeout: 3 })` run unconditionally in `finally`
 * on both normal completion and uncaught exceptions.
 *
 * @param {string} taskName
 * @param {(ctx: { sql: any, lease: any, dispatcher: any, signal: AbortSignal, workerIndex: number, workerTotal: number, workerSlot: number }) => Promise<any>} taskFn
 * @param {object} [options={}]
 */
export async function runFleetLifecycle(taskName, taskFn, options = {}) {
  if (typeof taskFn !== 'function') {
    throw new TypeError('runFleetLifecycle requires an async task callback function.');
  }

  const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
  const {
    sqlClient = null,
    sqlOptions = undefined,
    requireDb = true,
    lease: injectedLease = null,
    leaseOptions = {},
    dispatcher: injectedDispatcher = null,
    setDefaultDispatcher = null,
    loadEnv = !isTestEnv,
    createSqlClientFn = createSqlClient,
    worker: workerOptions = {},
    registerSignalHandlers = true,
    exitOnSignal = !isTestEnv,
    onSignal = null
  } = options;

  const shouldLoadEnv = options.loadEnv !== undefined ? Boolean(options.loadEnv) : Boolean(loadEnv);
  if (shouldLoadEnv) {
    loadDotEnvIfPresent();
  }

  const dispatcher = injectedDispatcher || (
    setDefaultDispatcher
      ? await bootstrapUndiciKeepAliveDispatcher(setDefaultDispatcher)
      : null
  );

  const sanitizedTask = String(taskName || 'cli-worker')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'cli-worker';

  const lease = injectedLease || startInstaBoxActivityLease(taskName, leaseOptions);
  let sql = sqlClient || null;
  let cleanupPromise = null;

  const cleanupResources = () => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        try {
          if (lease && typeof lease.stop === 'function') {
            await lease.stop();
          }
        } catch (_) {}
        try {
          if (sql && typeof sql.end === 'function') {
            await sql.end({ timeout: 5 });
          }
        } catch (_) {}
        try {
          await closeSafeExternalFetch();
        } catch (_) {}
        try {
          if (dispatcher && typeof dispatcher.close === 'function') {
            await dispatcher.close();
          }
        } catch (_) {}
        try {
          if (!injectedDispatcher && typeof setDefaultDispatcher === 'function') {
            setDefaultDispatcher(null);
          }
        } catch (_) {}
      })();
    }
    return cleanupPromise;
  };

  const abortController = new AbortController();
  let receivedSignal = null;
  let handleSignal = null;
  if (registerSignalHandlers) {
    handleSignal = (sig) => {
      const exitCode = sig === 'SIGINT' ? 130 : 143;
      if (typeof onSignal === 'function') {
        try { onSignal(sig); } catch (_) {}
      }
      if (!receivedSignal) {
        receivedSignal = sig;
        if (!abortController.signal.aborted) {
          abortController.abort(new Error(`Fleet worker received ${sig}`));
        }
        return;
      }
      cleanupResources().finally(() => {
        if (exitOnSignal) {
          process.exit(exitCode);
        }
      });
    };
    process.on('SIGTERM', handleSignal);
    process.on('SIGINT', handleSignal);
  }

  try {
    const dbUrl = options.dbUrl !== undefined ? options.dbUrl : process.env.DATABASE_URL;
    if (!sql) {
      if (dbUrl) {
        const mergedSqlOptions = {
          applicationName: `pae-${sanitizedTask}`.slice(0, 63),
          ...(sqlOptions && typeof sqlOptions === 'object' ? sqlOptions : {})
        };
        const boundedMax = mergedSqlOptions.max ?? (process.env.PG_POOL_MAX ? undefined : 2);
        if (boundedMax !== undefined) {
          mergedSqlOptions.max = boundedMax;
        }
        sql = createSqlClientFn(dbUrl, mergedSqlOptions);
      } else if (requireDb) {
        throw new Error(`DATABASE_URL environment variable is required for ${taskName}.`);
      }
    }

    const worker = resolveWorkerPartition(workerOptions);
    if (
      process.env.NODE_ENV !== 'test' &&
      !process.env.NODE_TEST_CONTEXT &&
      worker.workerTotal > 1 &&
      !options.skipStartupJitter
    ) {
      const jitterMs = Math.max(0, Math.min(2500, (worker.workerSlot - 1) * 120) + Math.floor(Math.random() * 300));
      if (jitterMs > 0) {
        await sleepAbortable(jitterMs, abortController.signal);
      }
    }
    if (lease && lease.ready && typeof lease.ready.then === 'function') {
      const readyTimeoutMs = Math.max(10, Math.min(10_000, Number(options.leaseReadyTimeoutMs ?? 3000) || 3000));
      const raceCtrl = new AbortController();
      const onParentAbort = () => raceCtrl.abort(abortController.signal.reason);
      if (abortController.signal.aborted) {
        raceCtrl.abort(abortController.signal.reason);
      } else {
        abortController.signal.addEventListener('abort', onParentAbort, { once: true });
      }
      try {
        await Promise.race([
          lease.ready,
          sleepAbortable(readyTimeoutMs, raceCtrl.signal)
        ]).catch(() => {});
      } finally {
        abortController.signal.removeEventListener('abort', onParentAbort);
        if (!raceCtrl.signal.aborted) raceCtrl.abort();
      }
    }
    const result = await taskFn({
      sql,
      lease,
      dispatcher,
      signal: abortController.signal,
      ...worker
    });
    if (receivedSignal && exitOnSignal) {
      process.exitCode = receivedSignal === 'SIGINT' ? 130 : 143;
    }
    return result;
  } finally {
    if (handleSignal) {
      process.off('SIGTERM', handleSignal);
      process.off('SIGINT', handleSignal);
    }
    await cleanupResources();
  }
}
