/**
 * src/lib/net-guard.mjs
 *
 * Socket-Level Pinned-IP SSRF Guard (`node:net` BlockList + Undici DNS IP Pinning).
 *
 * Eliminates DNS Rebinding (TOCTOU) vulnerabilities across HTTP/HTTPS external fetches
 * (`ads.txt`, RDAP, `crt.sh`, `domainee`) and raw TCP port-43 WHOIS sockets by:
 * 1. Blocking all private, loopback, link-local, multicast, CGNAT, benchmark,
 *    documentation, broadcast, IPv4-mapped IPv6, ULA, NAT64, 6to4, and Teredo ranges
 *    via split `node:net` `BlockList` instances (avoiding Node's IPv4-to-`::ffff:` cross-match).
 * 2. Resolving DNS once per hop, validating ALL returned A/AAAA addresses, and pinning
 *    the outbound socket directly to the verified IP via `undici.Agent` custom `connect.lookup`
 *    (or direct IP connection in `connectSafeTcpSocket`).
 */

import net from 'node:net';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Agent, fetch as undiciFetch } from 'undici';
import {
  SsrfBlockedError,
  normalizeHostLiteral,
  validateSafeExternalUrl,
  resolveAndValidateHost
} from './net-guard-policy.mjs';

export {
  SsrfBlockedError,
  validateSafeExternalUrl
};

const SENSITIVE_REDIRECT_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'x-api-key'];
const DEFAULT_SAFE_FETCH_TIMEOUT_MS = 15_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function stripCrossOriginRedirectHeaders(headersInit, prevOrigin, nextOrigin) {
  if (!headersInit || prevOrigin === nextOrigin) return headersInit;
  if (Array.isArray(headersInit)) {
    const outTuples = [];
    for (const pair of headersInit) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const k = String(pair[0] ?? '');
      if (!SENSITIVE_REDIRECT_HEADERS.includes(k.toLowerCase())) {
        outTuples.push([k, pair[1]]);
      }
    }
    return outTuples;
  }
  const out = {};
  if (typeof headersInit.entries === 'function') {
    for (const [k, v] of headersInit.entries()) {
      const keyStr = String(k ?? '');
      if (!SENSITIVE_REDIRECT_HEADERS.includes(keyStr.toLowerCase())) {
        out[keyStr] = v;
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(headersInit)) {
    if (!SENSITIVE_REDIRECT_HEADERS.includes(k.toLowerCase())) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Creates a DNS-pinned SSRF-safe `fetch` function backed by an `undici.Agent` whose
 * `connect.lookup` callback strictly serves the pre-validated IP(s) resolved for each hop.
 */
function createPinnedSafeFetch({
  lookupFn = null,
  defaultMaxRedirects = 5,
  connectTimeoutMs = 6000,
  keepAliveTimeoutMs = 10_000,
  fetchFn = undiciFetch
} = {}) {
  const pinnedHopContext = new AsyncLocalStorage();

  const pinnedLookup = (hostname, opts, callback) => {
    const cb = typeof opts === 'function' ? opts : callback;
    const lookupOpts = typeof opts === 'object' && opts !== null ? opts : {};
    const cleanHost = normalizeHostLiteral(hostname);
    const store = pinnedHopContext.getStore();

    const deliver = (records) => {
      const familyFilter = lookupOpts.family === 4 || lookupOpts.family === 6 ? lookupOpts.family : 0;
      const matching = familyFilter
        ? records.filter((r) => r.family === familyFilter)
        : records;
      const chosen = matching.length > 0 ? matching : records;
      if (lookupOpts.all) {
        return cb(null, chosen.map((r) => ({ address: r.address, family: r.family })));
      }
      return cb(null, chosen[0].address, chosen[0].family);
    };

    if (store && store.host === cleanHost && Array.isArray(store.records) && store.records.length > 0) {
      // Defer asynchronously so tls.connect() finishes attaching error listeners before connect() runs.
      process.nextTick(() => deliver(store.records));
      return;
    }

    // Defense-in-depth fallback if socket pool dials outside immediate hop store
    const fallbackTimeoutMs = store?.deadlineAt > 0 ? Math.max(1, store.deadlineAt - Date.now()) : undefined;
    resolveAndValidateHost(cleanHost, {
      lookupFn: store?.lookupFn || lookupFn,
      ...(fallbackTimeoutMs !== undefined ? { timeoutMs: fallbackTimeoutMs } : {}),
      signal: store?.signal || null,
      resolverServers: store?.resolverServers || null
    })
      .then((records) => deliver(records))
      .catch((err) => cb(err));
  };

  const agent = new Agent({
    connections: 16,
    connect: {
      timeout: connectTimeoutMs,
      lookup: pinnedLookup
    },
    keepAliveTimeout: keepAliveTimeoutMs,
    keepAliveMaxTimeout: keepAliveTimeoutMs * 2
  });

  async function pinnedSafeFetch(rawUrl, options = {}) {
    const {
      maxRedirects = defaultMaxRedirects,
      timeoutMs,
      disableTimeout = false,
      followRedirects = options.redirect !== 'manual',
      lookupFn: perCallLookupFn = null,
      fetchFn: perCallFetchFn = null,
      resolverServers = null,
      ...fetchInit
    } = options;

    const rawTimeout = (timeoutMs === undefined || timeoutMs === null || timeoutMs === 0)
      ? DEFAULT_SAFE_FETCH_TIMEOUT_MS
      : Number(timeoutMs);
    const effectiveTimeoutMs = disableTimeout === true
      ? 0
      : (Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_SAFE_FETCH_TIMEOUT_MS);

    const effectiveLookupFn = perCallLookupFn || lookupFn;
    const activeFetchFn = typeof perCallFetchFn === 'function' ? perCallFetchFn : fetchFn;
    let currentUrl = rawUrl instanceof URL ? rawUrl.toString() : String(rawUrl || '');
    let currentHeaders = fetchInit.headers;
    let currentMethod = String(fetchInit.method || 'GET').toUpperCase();
    let currentBody = fetchInit.body;

    const parsedMaxRedirects = Number(maxRedirects);
    const hopLimit = followRedirects
      ? Math.max(0, Number.isFinite(parsedMaxRedirects) ? Math.trunc(parsedMaxRedirects) : defaultMaxRedirects)
      : 0;

    const callerSignal = fetchInit.signal || null;
    const deadlineAt = effectiveTimeoutMs > 0 ? (Date.now() + effectiveTimeoutMs) : 0;
    let combinedSignal = callerSignal;
    if (effectiveTimeoutMs > 0) {
      const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
      combinedSignal = callerSignal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([callerSignal, timeoutSignal])
        : timeoutSignal;
    }

    for (let hop = 0; hop <= hopLimit; hop++) {
      const check = validateSafeExternalUrl(currentUrl);
      if (!check.safe) {
        throw new SsrfBlockedError(`Blocked unsafe URL (${check.reason})`, {
          host: check.host || '',
          reason: check.reason
        });
      }

      if (combinedSignal?.aborted) {
        throw combinedSignal.reason || new DOMException('The operation was aborted.', 'AbortError');
      }

      let remainingMs = 0;
      if (deadlineAt > 0) {
        remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          const timeoutErr = new DOMException(`The operation timed out after ${effectiveTimeoutMs}ms.`, 'TimeoutError');
          timeoutErr.code = 'ETIMEDOUT';
          throw timeoutErr;
        }
      }

      const verifiedRecords = await resolveAndValidateHost(check.host, {
        lookupFn: effectiveLookupFn,
        timeoutMs: deadlineAt > 0 ? remainingMs : 0,
        signal: combinedSignal,
        resolverServers
      });

      if (combinedSignal?.aborted) {
        throw combinedSignal.reason || new DOMException('The operation was aborted.', 'AbortError');
      }

      const res = await pinnedHopContext.run(
        { host: check.host, records: verifiedRecords, lookupFn: effectiveLookupFn, deadlineAt, signal: combinedSignal, resolverServers },
        () => activeFetchFn(check.url, {
          ...fetchInit,
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody,
          ...(combinedSignal ? { signal: combinedSignal } : {}),
          redirect: 'manual',
          dispatcher: agent
        })
      );

      if (!followRedirects || !REDIRECT_STATUSES.has(res.status)) {
        return res;
      }

      const location = res.headers.get('location');
      try {
        if (res.body && !res.bodyUsed) await res.body.cancel();
      } catch (_) {}

      if (!location) {
        throw new Error(`Redirect HTTP ${res.status} missing Location header`);
      }
      if (hop >= hopLimit) {
        throw new Error(`Maximum safe redirect hops (${hopLimit}) exceeded`);
      }

      let nextUrlObj;
      try {
        nextUrlObj = new URL(location, check.url);
      } catch (_) {
        throw new SsrfBlockedError(`Malformed redirect Location URL from ${check.host}`, {
          host: check.host,
          reason: 'INVALID_REDIRECT_URL'
        });
      }
      currentHeaders = stripCrossOriginRedirectHeaders(currentHeaders, check.parsed.origin, nextUrlObj.origin);
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      currentUrl = nextUrlObj.toString();
    }

    throw new Error('Unreachable safeExternalFetch redirect state');
  }

  pinnedSafeFetch.close = () => agent.close();
  pinnedSafeFetch.agent = agent;
  return pinnedSafeFetch;
}

let defaultSafeFetchInstance = null;

function getOrCreateDefaultSafeFetch() {
  if (!defaultSafeFetchInstance) {
    defaultSafeFetchInstance = createPinnedSafeFetch();
  }
  return defaultSafeFetchInstance;
}

/**
 * Default shared SSRF-safe external HTTP/HTTPS fetch with DNS IP pinning and safe redirect hops.
 */
export async function safeExternalFetch(url, options = {}) {
  return await getOrCreateDefaultSafeFetch()(url, options);
}

/**
 * Closes and resets the lazily-created default SSRF-safe Undici Agent idempotently.
 * Subsequent `safeExternalFetch()` calls create a clean new pinned Agent.
 */
export async function closeSafeExternalFetch() {
  const inst = defaultSafeFetchInstance;
  defaultSafeFetchInstance = null;
  if (inst && typeof inst.close === 'function') {
    await inst.close();
  }
}

/**
 * Resolves `host`, validates ALL returned IPs against the SSRF `BlockList`, and opens a
 * `node:net` TCP socket directly to the verified IP literal so DNS rebinding is impossible.
 */
export async function connectSafeTcpSocket({
  host,
  port = 43,
  timeoutMs = 3500,
  signal = null,
  lookupFn = null,
  resolverServers = null,
  createConnectionFn = net.createConnection
} = {}) {
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    throw new SsrfBlockedError(`Invalid TCP port: ${port}`, { host: String(host || ''), reason: 'INVALID_PORT' });
  }

  const parsedTimeout = Number(timeoutMs);
  const totalTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? Math.trunc(parsedTimeout) : 0;
  const deadlineAt = totalTimeoutMs > 0 ? (Date.now() + totalTimeoutMs) : 0;

  const verifiedRecords = await resolveAndValidateHost(host, {
    lookupFn,
    timeoutMs: totalTimeoutMs > 0 ? totalTimeoutMs : 0,
    signal,
    resolverServers
  });
  const primary = verifiedRecords[0];

  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException(String(signal.reason || 'The operation was aborted.'), 'AbortError');
  }

  const remainingMs = deadlineAt > 0 ? (deadlineAt - Date.now()) : 0;
  if (deadlineAt > 0 && remainingMs <= 0) {
    const timeoutErr = new Error(`TCP connect timeout after ${totalTimeoutMs}ms`);
    timeoutErr.code = 'ETIMEDOUT';
    throw timeoutErr;
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let socket = null;
    let onAbort = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (socket) {
        try {
          socket.removeAllListeners();
          socket.destroy();
        } catch (_) {}
      }
      reject(err);
    };

    if (signal) {
      onAbort = () => fail(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException(String(signal.reason || 'The operation was aborted.'), 'AbortError')
      );
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (remainingMs > 0) {
      timer = setTimeout(() => {
        const timeoutErr = new Error(`TCP connect timeout after ${totalTimeoutMs}ms`);
        timeoutErr.code = 'ETIMEDOUT';
        fail(timeoutErr);
      }, remainingMs);
      timer?.unref?.();
    }

    try {
      socket = createConnectionFn({
        host: primary.address,
        port: numericPort,
        family: primary.family
      });

      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(socket);
      });

      socket.once('error', (err) => {
        fail(err);
      });
    } catch (err) {
      fail(err);
    }
  });
}
