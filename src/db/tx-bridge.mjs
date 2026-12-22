/**
 * PostgreSQL Transaction Bridge, Lazy Retry Proxy & Pool Metrics Tracker
 */

import { isReadOnlyQuery } from './sql-readonly.mjs';
import { isTransientPgConnectionError, withDbRetry } from './retry.mjs';
import {
  sanitizeSqlCallArgs,
  sanitizeUnsafeArgs,
  wrapArrayHelper,
  wrapScopedTxClient
} from './client-config.mjs';

let activeQueryCount = 0;
let totalQueryCount = 0;
export const CLIENT_POOL_METRICS = new WeakMap();

export function getGlobalQueryMetrics() {
  return { activeQueryCount, totalQueryCount };
}

function getOrCreateClientMetrics(target) {
  let metrics = CLIENT_POOL_METRICS.get(target);
  if (!metrics) {
    metrics = { inFlight: 0, totalExecuted: 0, ended: false };
    CLIENT_POOL_METRICS.set(target, metrics);
  }
  return metrics;
}

function recordQueryStart(metrics) {
  activeQueryCount = Math.max(0, activeQueryCount + 1);
  totalQueryCount += 1;
  if (metrics) {
    metrics.inFlight = Math.max(0, metrics.inFlight + 1);
    metrics.totalExecuted += 1;
  }
}

function recordQueryEnd(metrics) {
  activeQueryCount = Math.max(0, activeQueryCount - 1);
  if (metrics) {
    metrics.inFlight = Math.max(0, metrics.inFlight - 1);
  }
}

function executeAtomicTransaction(beginFn, queriesOrFn) {
  return beginFn(async (tx) => {
    if (typeof queriesOrFn === 'function') {
      const res = await queriesOrFn(tx);
      if (Array.isArray(res)) {
        const out = [];
        for (const item of res) {
          out.push(typeof item === 'function' ? await item(tx) : await item);
        }
        return out;
      }
      return res;
    }
    if (Array.isArray(queriesOrFn)) {
      const out = [];
      for (const q of queriesOrFn) {
        out.push(typeof q === 'function' ? await q(tx) : await q);
      }
      return out;
    }
    throw new TypeError(
      '[INVARIANT: ATOMIC-TRANSACTION-BUILDER] sql.transaction() strictly requires a callback or an array of lazy query builders.'
    );
  });
}

function RetryablePendingQuery() {}

function wrapPendingQueryMetricsOnly(pending, metrics) {
  if (!pending || typeof pending.then !== 'function' || pending.__paeMetricsWrapped || pending.__paeRetryWrapped) {
    return pending;
  }
  const origThen = pending.then.bind(pending);
  if (pending.constructor === Promise) {
    origThen(() => {}, () => {});
    Object.defineProperty(pending, 'constructor', {
      value: RetryablePendingQuery,
      configurable: true,
      enumerable: false,
      writable: true
    });
  }

  let settledPromise = null;
  const executeOnce = () => {
    if (!settledPromise) {
      settledPromise = (async () => {
        recordQueryStart(metrics);
        try {
          return await new Promise((resolve, reject) => {
            origThen(resolve, reject);
          });
        } finally {
          recordQueryEnd(metrics);
        }
      })();
    }
    return settledPromise;
  };

  Object.defineProperty(pending, '__paeMetricsWrapped', { value: true, enumerable: false });
  Object.defineProperty(pending, 'then', {
    value: (onFulfilled, onRejected) => executeOnce().then(onFulfilled, onRejected),
    configurable: true,
    enumerable: false,
    writable: true
  });
  return pending;
}

function wrapPendingQueryRetry(pending, invokeFn, retryOptions = {}, metrics = null) {
  if (!pending || typeof pending.then !== 'function' || pending.__paeRetryWrapped) {
    return pending;
  }
  const isReadOnly = retryOptions.isReadOnly !== false;
  const origThen = pending.then.bind(pending);
  if (pending.constructor === Promise) {
    // Silence eager unhandled rejection before .then() is awaited and ensure V8 PromiseResolve invokes custom .then
    origThen(() => {}, () => {});
    Object.defineProperty(pending, 'constructor', {
      value: RetryablePendingQuery,
      configurable: true,
      enumerable: false,
      writable: true
    });
  }
  const modifiers = [];
  for (const modName of ['values', 'raw', 'simple']) {
    if (typeof pending[modName] === 'function') {
      const origMod = pending[modName].bind(pending);
      Object.defineProperty(pending, modName, {
        value: (...modArgs) => {
          modifiers.push([modName, modArgs]);
          const res = origMod(...modArgs);
          return res === pending || !res ? pending : wrapPendingQueryRetry(res, () => {
            let rebuilt = invokeFn();
            for (const [m, a] of modifiers) {
              if (rebuilt && typeof rebuilt[m] === 'function') rebuilt = rebuilt[m](...a);
            }
            return rebuilt;
          }, retryOptions, metrics);
        },
        configurable: true,
        enumerable: false,
        writable: true
      });
    }
  }

  let settledPromise = null;

  const executeWithRetry = () => {
    if (!settledPromise) {
      settledPromise = (async () => {
        try {
          recordQueryStart(metrics);
          try {
            return await new Promise((resolve, reject) => {
              origThen(resolve, reject);
            });
          } finally {
            recordQueryEnd(metrics);
          }
        } catch (err) {
          const maxRetries = (isReadOnly || retryOptions.forceRetry) ? Math.max(0, Number(retryOptions.maxRetries ?? 4)) : 0;
          if (maxRetries === 0 || !isTransientPgConnectionError(err)) {
            throw err;
          }
          const baseDelayMs = Math.max(10, Number(retryOptions.baseDelayMs ?? 120));
          const maxDelayMs = Math.max(baseDelayMs, Number(retryOptions.maxDelayMs ?? 3000));
          const jitterFn = typeof retryOptions.jitterFn === 'function' ? retryOptions.jitterFn : Math.random;
          const sleepFn = typeof retryOptions.sleepFn === 'function'
            ? retryOptions.sleepFn
            : (ms) => new Promise((resolve) => setTimeout(resolve, ms));

          const firstDelay = Math.min(maxDelayMs, baseDelayMs);
          const firstJitter = Math.floor(jitterFn() * Math.max(20, Math.floor(firstDelay * 0.5)));
          await sleepFn(firstDelay + firstJitter);

          return await withDbRetry(async () => {
            recordQueryStart(metrics);
            try {
              let nextQuery = invokeFn();
              for (const [modName, modArgs] of modifiers) {
                if (nextQuery && typeof nextQuery[modName] === 'function') {
                  nextQuery = nextQuery[modName](...modArgs);
                }
              }
              if (nextQuery && typeof nextQuery.then === 'function') {
                return await nextQuery;
              }
              return nextQuery;
            } finally {
              recordQueryEnd(metrics);
            }
          }, {
            ...retryOptions,
            maxRetries: Math.max(0, maxRetries - 1),
            baseDelayMs: Math.min(maxDelayMs, baseDelayMs * 2)
          });
        }
      })();
    }
    return settledPromise;
  };

  Object.defineProperty(pending, '__paeRetryWrapped', { value: true, enumerable: false });
  Object.defineProperty(pending, 'then', {
    value: (onFulfilled, onRejected) => executeWithRetry().then(onFulfilled, onRejected),
    configurable: true,
    enumerable: false,
    writable: true
  });
  return pending;
}

/**
 * Wraps a postgres.js client with:
 * 1. Lazy fragment-safe SQLSTATE 53300 retry bridge (intercepting .then() only when awaited, never altering nested PendingQuery fragments).
 * 2. Clean `.transaction()` helper bridged onto `.begin()` with 53300 retry.
 *
 * @param {Function} pgClient
 * @param {object} [retryOptions]
 * @param {{ onEnd?: (pgClient: Function, wrappedClient: Function | null) => void }} [lifecycleHooks]
 * @returns {Function}
 */
export function attachTransactionBridge(pgClient, retryOptions = {}, lifecycleHooks = {}) {
  if (!pgClient || pgClient.__unifiedTxAttached) {
    return pgClient;
  }

  const metrics = getOrCreateClientMetrics(pgClient);
  let wrappedClient = null;
  const origBegin = typeof pgClient.begin === 'function' ? pgClient.begin.bind(pgClient) : null;
  const origUnsafe = typeof pgClient.unsafe === 'function' ? pgClient.unsafe.bind(pgClient) : null;
  const origArray = typeof pgClient.array === 'function' ? pgClient.array.bind(pgClient) : null;
  const origReserve = typeof pgClient.reserve === 'function' ? pgClient.reserve.bind(pgClient) : null;
  const origEnd = typeof pgClient.end === 'function' ? pgClient.end.bind(pgClient) : null;
  const safeArray = origArray ? wrapArrayHelper(origArray) : null;
  const safeReserve = origReserve ? async (...rArgs) => wrapScopedTxClient(await origReserve(...rArgs)) : null;

  if (origEnd) {
    pgClient.end = async (...args) => {
      metrics.ended = true;
      if (typeof lifecycleHooks?.onEnd === 'function') {
        lifecycleHooks.onEnd(pgClient, wrappedClient);
      }
      return await origEnd(...args);
    };
  }

  // Guarded begin helper: marks errors with __paeEnteredTxCallback = true once the transaction callback starts
  // so outer `withDbRetry` loops (including callers using `sql.noRetry.begin`) NEVER replay committed writes.
  const runGuardedBeginOnce = async (...args) => {
    let enteredCallback = false;
    const cbIdx = args.findLastIndex((a) => typeof a === 'function');
    const wrappedArgs = cbIdx === -1
      ? args
      : args.map((arg, idx) => {
          if (idx !== cbIdx) return arg;
          return async (...cbArgs) => {
            enteredCallback = true;
            const [tx, ...rest] = cbArgs;
            return await arg(wrapScopedTxClient(tx), ...rest);
          };
        });

    recordQueryStart(metrics);
    try {
      return await origBegin(...wrappedArgs);
    } catch (err) {
      if (enteredCallback) {
        const nonRetryableErr = err && typeof err === 'object' ? err : new Error(String(err));
        Object.defineProperty(nonRetryableErr, '__paeEnteredTxCallback', {
          value: true,
          enumerable: false,
          configurable: true
        });
        throw nonRetryableErr;
      }
      throw err;
    } finally {
      recordQueryEnd(metrics);
    }
  };

  // Expose an unwrapped noRetry sibling so callers inside explicit `withDbRetry(...)` never double-stack retries,
  // while still preserving the non-retryable transaction callback guard and accurate pool telemetry.
  const noRetryBegin = origBegin ? (...args) => runGuardedBeginOnce(...args) : null;
  const noRetryTransaction = noRetryBegin
    ? async (queriesOrFn) => executeAtomicTransaction(noRetryBegin, queriesOrFn)
    : undefined;
  const noRetryUnsafe = origUnsafe
    ? (...args) => wrapPendingQueryMetricsOnly(origUnsafe(...sanitizeUnsafeArgs(args)), metrics)
    : null;

  const noRetryClient = new Proxy(pgClient, {
    get(target, prop, receiver) {
      if (prop === 'begin' && noRetryBegin) return noRetryBegin;
      if (prop === 'unsafe' && noRetryUnsafe) return noRetryUnsafe;
      if (prop === 'array' && safeArray) return safeArray;
      if (prop === 'reserve' && safeReserve) return safeReserve;
      if (prop === 'transaction' && noRetryTransaction) return noRetryTransaction;
      if (prop === 'json' && typeof target.json === 'function') return target.json.bind(target);
      if (prop === 'noRetry') return noRetryClient;
      return Reflect.get(target, prop, receiver);
    },
    apply(target, thisArg, args) {
      const cleanArgs = sanitizeSqlCallArgs(args);
      const result = Reflect.apply(target, thisArg, cleanArgs);
      const isTemplateCall = Array.isArray(cleanArgs[0]) && Object.hasOwn(cleanArgs[0], 'raw');
      if (isTemplateCall && result && typeof result.then === 'function') {
        return wrapPendingQueryMetricsOnly(result, metrics);
      }
      return result;
    }
  });
  CLIENT_POOL_METRICS.set(noRetryClient, metrics);

  if (origBegin) {
    pgClient.begin = async (...args) => {
      return await withDbRetry(() => runGuardedBeginOnce(...args), retryOptions);
    };
  }

  if (origUnsafe) {
    pgClient.unsafe = (...args) => {
      const cleanArgs = sanitizeUnsafeArgs(args);
      const invoke = () => origUnsafe(...cleanArgs);
      const pending = invoke();
      const isReadOnly = isReadOnlyQuery(cleanArgs[0]);
      return wrapPendingQueryRetry(pending, invoke, { ...retryOptions, isReadOnly }, metrics);
    };
  }

  if (safeArray) pgClient.array = safeArray;
  if (safeReserve) pgClient.reserve = safeReserve;

  if (typeof pgClient.transaction !== 'function' && typeof pgClient.begin === 'function') {
    pgClient.transaction = async (queriesOrFn) => {
      return await executeAtomicTransaction(pgClient.begin, queriesOrFn);
    };
  }

  pgClient.__unifiedTxAttached = true;
  pgClient.__atomicBuilderWrapped = true;

  wrappedClient = new Proxy(pgClient, {
    get(target, prop, receiver) {
      if (prop === 'array' && safeArray) return safeArray;
      if (prop === 'reserve' && safeReserve) return safeReserve;
      if (prop === 'json' && typeof target.json === 'function') return target.json.bind(target);
      if (prop === 'noRetry') return noRetryClient;
      return Reflect.get(target, prop, receiver);
    },
    apply(target, thisArg, args) {
      const cleanArgs = sanitizeSqlCallArgs(args);
      const invoke = () => Reflect.apply(target, thisArg, cleanArgs);
      const result = invoke();
      const isTemplateCall = Array.isArray(cleanArgs[0]) && Object.hasOwn(cleanArgs[0], 'raw');
      if (isTemplateCall && result && typeof result.then === 'function') {
        const isReadOnly = isReadOnlyQuery(cleanArgs[0], cleanArgs.slice(1));
        return wrapPendingQueryRetry(result, invoke, { ...retryOptions, isReadOnly }, metrics);
      }
      return result;
    }
  });
  CLIENT_POOL_METRICS.set(wrappedClient, metrics);
  return wrappedClient;
}
