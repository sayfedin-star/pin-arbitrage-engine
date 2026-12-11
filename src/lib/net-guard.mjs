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
import dns from 'node:dns/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Agent, fetch as undiciFetch } from 'undici';
import {
  SsrfBlockedError,
  IPV4_BLOCKLIST,
  IPV6_BLOCKLIST,
  normalizeHostLiteral,
  isBlockedIp,
  isBlockedHostname,
  validateSafeExternalUrl,
  resolveAndValidateHost
} from './net-guard-policy.mjs';

export {
  SsrfBlockedError,
  IPV4_BLOCKLIST,
  IPV6_BLOCKLIST,
  normalizeHostLiteral,
  isBlockedIp,
  isBlockedHostname,
  validateSafeExternalUrl,
  resolveAndValidateHost
};

const SENSITIVE_REDIRECT_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'x-api-key'];
const DEFAULT_SAFE_FETCH_TIMEOUT_MS = 15_000;

export function stripCrossOriginRedirectHeaders(headersInit, prevOrigin, nextOrigin) {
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
export function createPinnedSafeFetch({
  lookupFn = dns.lookup,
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
        return cb(null, chosen);
      }
      return cb(null, chosen[0].address, chosen[0].family);
    };

    if (store && store.host === cleanHost && Array.isArray(store.records) && store.records.length > 0) {
      return deliver(store.records);
    }

    // Defense-in-depth fallback if socket pool dials outside immediate hop store
    resolveAndValidateHost(cleanHost, { lookupFn: store?.lookupFn || lookupFn })
      .then((records) => deliver(records))
      .catch((err) => cb(err));
  };

  const agent = new Agent({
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
      ...fetchInit
    } = options;

    const rawTimeout = (timeoutMs === undefined || timeoutMs === null || timeoutMs === 0)
      ? DEFAULT_SAFE_FETCH_TIMEOUT_MS
      : Number(timeoutMs);
    const effectiveTimeoutMs = disableTimeout === true
      ? 0
      : (Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_SAFE_FETCH_TIMEOUT_MS);

    const effectiveLookupFn = perCallLookupFn || lookupFn;
    let currentUrl = rawUrl instanceof URL ? rawUrl.toString() : String(rawUrl || '');
    let currentHeaders = fetchInit.headers;
    let currentMethod = String(fetchInit.method || 'GET').toUpperCase();
    let currentBody = fetchInit.body;

    const parsedMaxRedirects = Number(maxRedirects);
    const hopLimit = followRedirects
      ? Math.max(0, Number.isFinite(parsedMaxRedirects) ? Math.trunc(parsedMaxRedirects) : defaultMaxRedirects)
      : 0;

    for (let hop = 0; hop <= hopLimit; hop++) {
      const check = validateSafeExternalUrl(currentUrl);
      if (!check.safe) {
        throw new SsrfBlockedError(`Blocked unsafe URL (${check.reason})`, {
          host: check.host || '',
          reason: check.reason
        });
      }

      const verifiedRecords = await resolveAndValidateHost(check.host, { lookupFn: effectiveLookupFn });

      let signal = fetchInit.signal;
      if (!signal && effectiveTimeoutMs > 0) {
        signal = AbortSignal.timeout(effectiveTimeoutMs);
      }

      const res = await pinnedHopContext.run(
        { host: check.host, records: verifiedRecords, lookupFn: effectiveLookupFn },
        () => fetchFn(check.url, {
          ...fetchInit,
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody,
          signal,
          redirect: 'manual',
          dispatcher: agent
        })
      );

      if (!followRedirects || res.status < 300 || res.status >= 400) {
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

      const nextUrlObj = new URL(location, check.url);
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
  lookupFn = dns.lookup,
  createConnectionFn = net.createConnection
} = {}) {
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    throw new SsrfBlockedError(`Invalid TCP port: ${port}`, { host: String(host || ''), reason: 'INVALID_PORT' });
  }

  const verifiedRecords = await resolveAndValidateHost(host, { lookupFn });
  const primary = verifiedRecords[0];

  return await new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let socket = null;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (socket) {
        try {
          socket.removeAllListeners();
          socket.destroy();
        } catch (_) {}
      }
      reject(err);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const timeoutErr = new Error(`TCP connect timeout after ${timeoutMs}ms`);
        timeoutErr.code = 'ETIMEDOUT';
        fail(timeoutErr);
      }, timeoutMs);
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
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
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
