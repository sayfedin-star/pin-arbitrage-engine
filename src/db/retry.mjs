/**
 * PostgreSQL Transient Error Classifiers & Exponential Backoff Retry
 */

const PG_TRANSIENT_CONNECTION_CODES = new Set([
  '53300', '53400', '08006', '08001', '08003', '08004', '57P01', '57P02', '57P03',
  'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'CONNECT_TIMEOUT',
  'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN'
]);

const PG_RETRYABLE_LOCK_CODES = new Set(['40P01', '55P03', '40001']);

/**
 * Returns true ONLY for PostgreSQL server-aborted lock/deadlock/serialization SQLSTATEs
 * (`40P01` deadlock_detected, `55P03` lock_not_available, `40001` serialization_failure)
 * where PostgreSQL guarantees the transaction rolled back server-side before returning.
 * Explicitly NEVER matches `08*` connection drops or `22*`/`23*`/`42*` fatal errors.
 */
export function isRetryablePgLockError(err) {
  if (!err) return false;
  const code = String(err.code || err.sqlState || '').trim().toUpperCase();
  return PG_RETRYABLE_LOCK_CODES.has(code);
}

/**
 * Returns true if error is a PostgreSQL connection slot exhaustion (SQLSTATE 53300)
 * or transient socket/connection drop safe for automatic exponential-backoff retry.
 */
export function isTransientPgConnectionError(err) {
  if (!err) return false;
  const code = String(err.code || err.sqlState || '').trim();
  if (PG_TRANSIENT_CONNECTION_CODES.has(code)) return true;
  const msg = String(err.message || '');
  return /too many clients already|remaining connection slots are reserved|sorry, too many clients|CONNECTION_CLOSED|CONNECTION_DESTROYED|CONNECT_TIMEOUT|ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|write EPIPE|Cannot read properties of null \(reading 'write'\)/i.test(msg);
}

/**
 * Returns true if error is a PostgreSQL statement timeout cancellation (SQLSTATE 57014).
 * Intentionally separated from automatic global retries so non-idempotent writes and fast Web APIs fail fast,
 * while explicit idempotent read callers can opt in via `withDbRetry(..., { retryOnStatementTimeout: true })`.
 */
export function isStatementTimeoutError(err) {
  if (!err) return false;
  const code = String(err.code || err.sqlState || '').trim();
  if (code === '57014') return true;
  const msg = String(err.message || '');
  return /canceling statement due to statement timeout/i.test(msg);
}

const FATAL_PG_SQLSTATE_RE = /^(?:0A|21|22|23|28|3D|3F|42|44|54)[0-9A-Z]{3}$|^25P02$/i;
const FATAL_PG_MESSAGE_RE = /invalid input syntax|jsonb_to_recordset|syntax error|column .* does not exist|relation .* does not exist|index row size|index row requires|cannot affect row a second time/i;

/**
 * Returns true if error is a fatal PostgreSQL programming/schema/constraint/data/limit SQLSTATE
 * (strict 5-char `0A*`/`21*`/`22*`/`23*`/`28*`/`3D*`/`3F*`/`42*`/`44*`/`54*` or `25P02`,
 * or canonical PG syntax/schema/B-Tree/cardinality error message), never falsely matching
 * transient/lock/timeout SQLSTATEs (`08*`, `40*`, `53*`, `55P03`, `57*`) or 3-digit HTTP codes (`429`, `422`).
 */
export function isFatalPgSqlError(err) {
  if (!err) return false;
  const sqlState = String(err?.code || err?.sqlState || '').trim();
  return FATAL_PG_SQLSTATE_RE.test(sqlState)
    || FATAL_PG_MESSAGE_RE.test(String(err?.message || ''));
}

/**
 * Returns true when an error is either a fatal PostgreSQL programming/schema/constraint SQLSTATE
 * or a transient PostgreSQL connection drop that must never be silently swallowed as a cache miss.
 */
export function isRethrowablePgError(err) {
  return isFatalPgSqlError(err) || isTransientPgConnectionError(err);
}

function sleepWithSignal(ms, signal, customSleepFn = null) {
  if (typeof customSleepFn === 'function') return customSleepFn(ms, signal);
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = null;
    const onAbort = () => { clearTimeout(timer); resolve(); };
    timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Executes an async database operation with Exponential Backoff + Jitter on transient connection errors,
 * optionally SQLSTATE 57014 statement timeouts (`retryOnStatementTimeout: true` for idempotent reads),
 * and optionally server-aborted lock/deadlock/serialization conflicts (`retryOnLockConflict: true` for
 * retryable transactions, safely bypassing `__paeEnteredTxCallback` ONLY for `40P01`/`55P03`/`40001`).
 * Respects `options.signal?.aborted` before and during retry backoff sleep.
 *
 * @template T
 * @param {() => Promise<T>} operation
 * @param {{ maxRetries?: number, baseDelayMs?: number, maxDelayMs?: number, retryOnStatementTimeout?: boolean, retryOnLockConflict?: boolean, fullJitter?: boolean, signal?: AbortSignal | null, jitterFn?: () => number, sleepFn?: (ms: number, signal?: AbortSignal | null) => Promise<void> }} [options]
 * @returns {Promise<T>}
 */
export async function withDbRetry(operation, options = {}) {
  const maxRetries = Math.max(0, Number(options.maxRetries ?? 4));
  const baseDelayMs = Math.max(10, Number(options.baseDelayMs ?? 120));
  const maxDelayMs = Math.max(baseDelayMs, Number(options.maxDelayMs ?? 3000));
  const retryOnStatementTimeout = Boolean(options.retryOnStatementTimeout);
  const retryOnLockConflict = Boolean(options.retryOnLockConflict);
  const fullJitter = Boolean(options.fullJitter);
  const signal = options.signal || null;
  const jitterFn = typeof options.jitterFn === 'function' ? options.jitterFn : Math.random;
  const customSleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : null;

  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (err) {
      const canRetry = (retryOnLockConflict && isRetryablePgLockError(err)) || (
        !err?.__paeEnteredTxCallback && (
          isTransientPgConnectionError(err) ||
          (retryOnStatementTimeout && isStatementTimeoutError(err))
        )
      );
      if (signal?.aborted || !canRetry || attempt >= maxRetries) {
        throw err;
      }
      const expDelay = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt));
      const rand = Math.max(0, Math.min(1, Number(jitterFn()) || 0));
      const delayMs = fullJitter
        ? Math.floor(rand * expDelay)
        : expDelay + Math.floor(rand * Math.max(20, Math.floor(expDelay * 0.5)));
      attempt += 1;
      await sleepWithSignal(delayMs, signal, customSleepFn);
      if (signal?.aborted) {
        throw err;
      }
    }
  }
}
