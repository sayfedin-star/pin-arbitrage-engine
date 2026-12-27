/**
 * Unified Fleet Runner & CLI Lifecycle Engine (scripts/lib/fleet-runner.mjs)
 *
 * Centralizes:
 * 1. .env loading via native Node.js `process.loadEnvFile()` (`./fleet-lease-and-http.mjs`)
 * 2. Undici keep-alive HTTP dispatcher bootstrap (`./fleet-lease-and-http.mjs`)
 * 3. `runFleetLifecycle(taskName, async ({ sql }) => ...)` guaranteeing `sql.end({ timeout: 5 })`,
 *    optional injected lifecycle handle teardown, and Undici dispatcher cleanup in `finally`
 * 4. Deterministic modulo partition & dynamic shard helpers
 * 5. GitHub Actions outputs, step summaries, CLI flag parsing, and progress bars
 */

import { sleepAbortable } from '../../src/utils.mjs';
import { createSqlClient } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { isPlainObject } from '../../src/domain/normalizers.mjs';
import { setDefaultDispatcher as defaultSetPinterestDispatcher } from '../../src/core/pinterest/client.mjs';
import { closeSafeExternalFetch } from '../../src/lib/net-guard.mjs';
import {
  loadDotEnvIfPresent,
  bootstrapUndiciKeepAliveDispatcher
} from './fleet-lease-and-http.mjs';
import { startLifecycleOvernightHeartbeat } from './overnight-heartbeat-renewer.mjs';
import {
  DEFAULT_FLEET_WORKER_TOTAL,
  COMPACT_MATRIX_BYTE_THRESHOLD,
  shouldUseCompactMatrix,
  serializeFleetMatrixJson,
  resolveWorkerPartition,
  writeGitHubOutput,
  appendStepSummary,
  renderMarkdownTable,
  renderProgressBar,
  parseCliFlags,
  parseOptionalWorkspaceId
} from './fleet-matrix.mjs';

export {
  loadDotEnvIfPresent,
  DEFAULT_FLEET_WORKER_TOTAL,
  COMPACT_MATRIX_BYTE_THRESHOLD,
  shouldUseCompactMatrix,
  serializeFleetMatrixJson,
  resolveWorkerPartition,
  writeGitHubOutput,
  appendStepSummary,
  renderMarkdownTable,
  renderProgressBar,
  parseCliFlags,
  parseOptionalWorkspaceId
};

/**
 * Awaits `Promise.allSettled(promises)` and rethrows the first rejected fatal PostgreSQL
 * SQLSTATE error (`22*`, `23*`, `42*`) with its original `code`/`sqlState` intact.
 */
export async function runSettledFatalSafe(promises) {
  const results = await Promise.allSettled(promises);
  for (const res of results) {
    if (res.status === 'rejected' && isFatalPgSqlError(res.reason)) {
      throw res.reason;
    }
  }
  return results;
}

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
    dispatcher: injectedDispatcher = null,
    setDefaultDispatcher: rawSetDefaultDispatcher = undefined,
    enableHttpKeepAlive = true,
    loadEnv = !isTestEnv,
    createSqlClientFn = createSqlClient,
    worker: workerOptions = {},
    registerSignalHandlers = true,
    exitOnSignal = !isTestEnv,
    onSignal = null
  } = options;

  const setDefaultDispatcher = rawSetDefaultDispatcher !== undefined
    ? rawSetDefaultDispatcher
    : ((!isTestEnv && enableHttpKeepAlive !== false) ? defaultSetPinterestDispatcher : null);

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

  const lease = injectedLease || null;
  let sql = sqlClient || null;
  let heartbeatRenewer = null;
  let cleanupPromise = null;

  const cleanupResources = () => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        try {
          if (heartbeatRenewer && typeof heartbeatRenewer.stop === 'function') {
            await heartbeatRenewer.stop();
          }
        } catch (_) {}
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
    heartbeatRenewer = startLifecycleOvernightHeartbeat({
      taskName, isTestEnv, options, workerIndex: worker.workerIndex, sql, abortController
    });
    let result;
    let taskError = null;
    try {
      result = await taskFn({ sql, lease, dispatcher, signal: abortController.signal, ...worker });
    } catch (err) {
      taskError = err;
    }
    if (heartbeatRenewer) await heartbeatRenewer.stop();
    const fatalHeartbeatErr = heartbeatRenewer?.getFatalError?.() || null;
    if (taskError) {
      if (fatalHeartbeatErr && !isFatalPgSqlError(taskError)) throw fatalHeartbeatErr;
      throw taskError;
    }
    if (fatalHeartbeatErr) throw fatalHeartbeatErr;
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

export function formatFleetStatusBadge(env = {}) {
  const stage1Result = String(env?.STAGE1_RESULT || 'success').toLowerCase().trim();
  return (stage1Result !== 'success' && stage1Result !== '')
    ? `🟡 **Partial Run (Stage 1 status: ${stage1Result})**`
    : '🟢 **Completed Successfully**';
}

/**
 * Enforces the 220 KB compact threshold and 256 KB GitHub Actions `$GITHUB_OUTPUT` ceiling,
 * invoking optional `compactFn(tasks)` once if the serialized payload exceeds `compactThreshold`.
 */
export function enforceBoundedFleetMatrix(
  matrixTasks = [],
  {
    compactFn = null,
    compactThreshold = COMPACT_MATRIX_BYTE_THRESHOLD,
    maxBytes = 256 * 1024,
    label = 'matrix_tasks'
  } = {}
) {
  let tasks = Array.isArray(matrixTasks) ? matrixTasks : [];
  let matrixJson = JSON.stringify(tasks);
  let compacted = false;
  if (typeof compactFn === 'function' && Buffer.byteLength(matrixJson, 'utf8') >= compactThreshold) {
    tasks = compactFn(tasks);
    matrixJson = JSON.stringify(tasks);
    compacted = true;
  }
  const bytes = Buffer.byteLength(matrixJson, 'utf8');
  if (bytes >= maxBytes) {
    throw new RangeError(`${label} payload (${bytes} bytes) exceeds GitHub Actions output limit (${maxBytes} bytes).`);
  }
  return { matrixTasks: tasks, matrixJson, bytes, compacted };
}

/**
 * Emits standard Stage-0 fleet dispatch outputs (`mode`, `task_count`, `matrix_tasks`,
 * plus any fleet-specific `extraOutputs`) to `$GITHUB_OUTPUT`.
 */
export async function emitFleetDispatchOutputs({
  mode,
  matrixTasks = [],
  githubOutputPath = process.env.GITHUB_OUTPUT || null,
  modeKey = 'mode',
  extraOutputs = null,
  maxBytes = 256 * 1024,
  label = 'matrix_tasks'
} = {}) {
  const tasks = Array.isArray(matrixTasks) ? matrixTasks : [];
  const { matrixJson, bytes } = serializeFleetMatrixJson(tasks, { maxBytes, label });
  await writeGitHubOutput(modeKey, mode, githubOutputPath);
  await writeGitHubOutput('task_count', String(tasks.length), githubOutputPath);
  await writeGitHubOutput('matrix_tasks', matrixJson, githubOutputPath);
  if (isPlainObject(extraOutputs)) {
    for (const [key, val] of Object.entries(extraOutputs)) {
      await writeGitHubOutput(key, val, githubOutputPath);
    }
  }
  return { matrixJson, bytes };
}

/**
 * Canonical Stage-0 shard plan emitter helper (`S10`): emits `$GITHUB_OUTPUT` matrix fields
 * via `emitFleetDispatchOutputs` and optionally appends a Stage-0 Markdown step summary.
 */
export async function emitFleetShardPlanOutputs({
  mode,
  matrixTasks = [],
  githubOutputPath = process.env.GITHUB_OUTPUT || null,
  stepSummaryPath = process.env.GITHUB_STEP_SUMMARY || null,
  stepSummaryMarkdown = '',
  modeKey = 'mode',
  extraOutputs = null,
  maxBytes = 256 * 1024,
  label = 'matrix_tasks'
} = {}) {
  const tasks = Array.isArray(matrixTasks) ? matrixTasks : [];
  const { matrixJson, bytes } = await emitFleetDispatchOutputs({
    mode,
    matrixTasks: tasks,
    githubOutputPath,
    modeKey,
    extraOutputs,
    maxBytes,
    label
  });
  if (stepSummaryPath && stepSummaryMarkdown) {
    appendStepSummary(stepSummaryMarkdown, stepSummaryPath);
  }
  return { mode, taskCount: tasks.length, matrixTasks: tasks, matrixJson, bytes };
}

/**
 * Parses and validates `--stage=<stage>` CLI arguments for 2-stage fleet orchestrators.
 */
export function parseFleetStageArgs(argv = process.argv.slice(2), env = process.env, { validStages, scriptName }) {
  const { flags } = parseCliFlags(argv);
  const rawStage = String(flags.stage ?? env?.FLEET_STAGE ?? '').trim().toLowerCase();
  if (!validStages.includes(rawStage)) {
    throw new Error(
      `Invalid or missing --stage="${rawStage}" for ${scriptName}. Expected ${validStages.map((s) => `--stage=${s}`).join(' or ')}.`
    );
  }
  return { stage: rawStage, flags };
}

/**
 * Executes a standard 2-stage (`dispatch` / `consolidate`) fleet CLI inside `runFleetLifecycle`,
 * applying the 120s statement timeout automatically on Stage 2 consolidation runs.
 */
export async function runTwoStageFleetCli({
  prefix,
  parseArgsFn,
  dispatchFn,
  consolidateFn,
  argv = process.argv.slice(2),
  options = {}
}) {
  const env = options.env || process.env;
  const { stage } = parseArgsFn(argv, env);
  const sqlOptions = stage === 'consolidate'
    ? { connection: { statement_timeout: 120000 } }
    : undefined;
  return runFleetLifecycle(
    `${prefix}-${stage}`,
    async ({ sql }) => (stage === 'dispatch' ? dispatchFn({ sql, env }) : consolidateFn({ sql, env })),
    { ...options, sqlOptions: options.sqlOptions ?? sqlOptions }
  );
}
