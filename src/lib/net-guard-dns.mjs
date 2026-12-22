/**
 * src/lib/net-guard-dns.mjs
 *
 * Non-blocking c-ares dual-stack DNS resolver (`resolve4` + `resolve6`) and
 * bounded custom-lookup wrapper for `src/lib/net-guard-policy.mjs` (`<= 320 NL`, L0 leaf).
 *
 * Tracks IPv4 and IPv6 settlements independently so:
 *  - Any blocked IP returned by either family immediately cancels the sibling and fails closed.
 *  - A valid public IP from one family arms a bounded sibling grace window (`<= 350ms`) instead
 *    of stalling/timing out on AAAA/A blackhole authoritative servers.
 *  - Zero-record failures inspect BOTH family errors for abort/timeout/cancel before falling
 *    through to `DNS_LOOKUP_FAILED`.
 */

import dns from 'node:dns/promises';

const DEFAULT_DNS_TIMEOUT_MS = 5000;
const DEFAULT_SIBLING_GRACE_MS = 350;

function createDnsTimeoutError(host, timeoutMs) {
  const err = new Error(`DNS resolution timed out for ${host} after ${timeoutMs}ms`);
  err.name = 'TimeoutError';
  err.code = 'ETIMEDOUT';
  return err;
}

export function createAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  return new DOMException(String(signal?.reason || 'The operation was aborted.'), 'AbortError');
}

function isAbortError(err) {
  if (!err || typeof err !== 'object') return false;
  return err.name === 'AbortError' || err.code === 'ABORT_ERR';
}

function isDnsTimeoutOrCancelError(err) {
  if (!err || typeof err !== 'object') return false;
  return (
    err.name === 'TimeoutError' ||
    err.code === 'ETIMEOUT' ||
    err.code === 'ETIMEDOUT' ||
    err.code === 'ECANCELLED'
  );
}

function isAbortOrTimeoutError(err) {
  return isAbortError(err) || isDnsTimeoutOrCancelError(err);
}

function resolveEffectiveDnsTimeout(timeoutMs) {
  if (timeoutMs === undefined || timeoutMs === null) return DEFAULT_DNS_TIMEOUT_MS;
  const n = Number(timeoutMs);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.trunc(n)) : 0;
}

function defaultLookupFailedError(host, err) {
  return new Error(`DNS lookup failed for ${host}: ${err?.message || err || 'no records'}`);
}

function classifyZeroRecordsFailure(host, errors, { signal, timeoutMs, createLookupFailedError }) {
  if (signal?.aborted) return createAbortError(signal);
  for (const err of errors) {
    if (isAbortError(err)) return err;
  }
  for (const err of errors) {
    if (isDnsTimeoutOrCancelError(err)) return createDnsTimeoutError(host, timeoutMs);
  }
  const primaryErr = errors.find(Boolean) || null;
  return createLookupFailedError(host, primaryErr);
}

export async function resolveHostViaCares(
  host,
  {
    timeoutMs = DEFAULT_DNS_TIMEOUT_MS,
    signal = null,
    resolverServers = null,
    validateRecords = null,
    createLookupFailedError = defaultLookupFailedError,
    perTryTimeoutMs = null,
    tries: customTries = null
  } = {}
) {
  if (signal?.aborted) throw createAbortError(signal);
  const effectiveTimeout = resolveEffectiveDnsTimeout(timeoutMs);
  const defaultPerTry = effectiveTimeout > 0 ? Math.min(effectiveTimeout, 2500) : 2500;
  const perTryTimeout = Number.isFinite(Number(perTryTimeoutMs)) && Number(perTryTimeoutMs) > 0
    ? Math.max(1, Math.trunc(Number(perTryTimeoutMs)))
    : defaultPerTry;
  const defaultTries = effectiveTimeout > 0 && effectiveTimeout <= 1500 ? 1 : 2;
  const tries = Number.isInteger(customTries) && customTries > 0 ? customTries : defaultTries;

  const resolver = new dns.Resolver({ timeout: perTryTimeout, tries });
  if (Array.isArray(resolverServers) && resolverServers.length > 0) {
    resolver.setServers(resolverServers);
  }

  const deadlineAt = effectiveTimeout > 0 ? (Date.now() + effectiveTimeout) : 0;
  const buildLookupFailedError = typeof createLookupFailedError === 'function'
    ? createLookupFailedError
    : defaultLookupFailedError;

  let overallTimer = null;
  let graceTimer = null;
  let onAbort = null;

  const cleanup = () => {
    if (overallTimer) {
      clearTimeout(overallTimer);
      overallTimer = null;
    }
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
      onAbort = null;
    }
  };

  const cancelResolverQuietly = () => {
    try { resolver.cancel(); } catch (_) {}
  };

  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      const state4 = { done: false, records: null, error: null };
      const state6 = { done: false, records: null, error: null };

      const finishResolve = (records, { cancelPending = false } = {}) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (cancelPending) cancelResolverQuietly();
        resolve(records);
      };

      const finishReject = (err, { cancelPending = false } = {}) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (cancelPending) cancelResolverQuietly();
        reject(err);
      };

      const maybeCompleteBothDone = () => {
        const combined = [...(state4.records || []), ...(state6.records || [])];
        if (combined.length > 0) {
          finishResolve(combined);
          return;
        }
        finishReject(classifyZeroRecordsFailure(host, [state4.error, state6.error], {
          signal,
          timeoutMs: effectiveTimeout || perTryTimeout,
          createLookupFailedError: buildLookupFailedError
        }));
      };

      const handleFamilyFulfilled = (family, addresses) => {
        if (settled) return;
        const rawRecords = Array.isArray(addresses)
          ? addresses.map((address) => ({ address, family }))
          : [];
        let validated = [];
        if (rawRecords.length > 0) {
          try {
            validated = typeof validateRecords === 'function' ? validateRecords(rawRecords) : rawRecords;
          } catch (err) {
            finishReject(err, { cancelPending: true });
            return;
          }
        }
        const myState = family === 4 ? state4 : state6;
        const otherState = family === 4 ? state6 : state4;
        myState.done = true;
        myState.records = validated;

        if (otherState.done) {
          maybeCompleteBothDone();
          return;
        }

        if (validated.length > 0 && !graceTimer) {
          const remainingMs = deadlineAt > 0 ? Math.max(1, deadlineAt - Date.now()) : DEFAULT_SIBLING_GRACE_MS;
          const graceMs = Math.min(DEFAULT_SIBLING_GRACE_MS, remainingMs);
          graceTimer = setTimeout(() => {
            graceTimer = null;
            if (settled) return;
            const ready = [...(state4.records || []), ...(state6.records || [])];
            if (ready.length > 0) {
              finishResolve(ready, { cancelPending: true });
            }
          }, graceMs);
          graceTimer?.unref?.();
        }
      };

      const handleFamilyRejected = (family, err) => {
        if (settled) return;
        const myState = family === 4 ? state4 : state6;
        const otherState = family === 4 ? state6 : state4;
        myState.done = true;
        myState.error = err;
        if (otherState.done) maybeCompleteBothDone();
      };

      if (signal) {
        if (signal.aborted) {
          finishReject(createAbortError(signal), { cancelPending: true });
          return;
        }
        onAbort = () => finishReject(createAbortError(signal), { cancelPending: true });
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (effectiveTimeout > 0) {
        overallTimer = setTimeout(() => {
          overallTimer = null;
          if (settled) return;
          const ready = [...(state4.records || []), ...(state6.records || [])];
          if (ready.length > 0) {
            finishResolve(ready, { cancelPending: true });
          } else {
            finishReject(createDnsTimeoutError(host, effectiveTimeout), { cancelPending: true });
          }
        }, effectiveTimeout);
        overallTimer?.unref?.();
      }

      try {
        resolver.resolve4(host).then(
          (addrs) => handleFamilyFulfilled(4, addrs),
          (err) => handleFamilyRejected(4, err)
        );
        resolver.resolve6(host).then(
          (addrs) => handleFamilyFulfilled(6, addrs),
          (err) => handleFamilyRejected(6, err)
        );
      } catch (err) {
        finishReject(err, { cancelPending: true });
      }
    });
  } finally {
    cleanup();
  }
}

export async function resolveHostViaCustomLookup(
  host,
  lookupFn,
  {
    timeoutMs = DEFAULT_DNS_TIMEOUT_MS,
    signal = null,
    createLookupFailedError = defaultLookupFailedError
  } = {}
) {
  if (signal?.aborted) throw createAbortError(signal);
  const effectiveTimeout = resolveEffectiveDnsTimeout(timeoutMs);
  const buildLookupFailedError = typeof createLookupFailedError === 'function'
    ? createLookupFailedError
    : defaultLookupFailedError;

  let timer = null;
  let onAbort = null;

  const lookupPromise = Promise.resolve().then(() => lookupFn(host, { all: true, verbatim: true }));
  lookupPromise.catch(() => {});

  const guardPromise = new Promise((_resolve, reject) => {
    if (signal) {
      if (signal.aborted) {
        reject(createAbortError(signal));
        return;
      }
      onAbort = () => reject(createAbortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (effectiveTimeout > 0) {
      timer = setTimeout(() => reject(createDnsTimeoutError(host, effectiveTimeout)), effectiveTimeout);
      timer?.unref?.();
    }
  });

  try {
    return await Promise.race([lookupPromise, guardPromise]);
  } catch (err) {
    if (err?.code === 'SSRF_BLOCKED' || isAbortOrTimeoutError(err)) throw err;
    throw buildLookupFailedError(host, err);
  } finally {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
      onAbort = null;
    }
  }
}
