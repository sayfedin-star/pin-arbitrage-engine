/**
 * scripts/lib/db-ws-tunnel-dialer.mjs
 *
 * Bare-Node RFC 6455 HTTP/1.1 101 WebSocket upgrade dialer + transient edge retry/backoff
 * helper for `scripts/lib/db-ws-tunnel-client.mjs` (0 third-party deps, 0 instabox imports).
 */

import { randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { redactCredentialSecrets } from '../../src/lib/ci-redaction.mjs';
import { computeWebSocketAcceptKey } from '../../src/lib/ws-frame-codec.mjs';
import { sleepAbortable } from '../../src/utils.mjs';

export const DEFAULT_MAX_RETRY_AFTER_MS = 10_000;
export const DEFAULT_BRIDGE_PATH = '/api/internal/db-bridge';
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RETRIES = 6;
export const DEFAULT_RETRY_BASE_DELAY_MS = 150;
export const SOCKET_KEEPALIVE_DELAY_MS = 15_000;

const MAX_HANDSHAKE_HEADER_BYTES = 16 * 1024;
const CRLF_CRLF = Buffer.from('\r\n\r\n', 'latin1');
const NON_NEG_FLOAT_RE = /^\d+(?:\.\d+)?$/;
const TRANSIENT_NET_ERROR_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'EHOSTUNREACH'
]);

export const waitMs = (ms, signal = null) => {
  if (!signal) {
    return new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
  }
  return sleepAbortable(ms, signal, 'Local client disconnected.');
};

function createDerivedAbortControl(callerSignal, isAbortedFn, pollMs = 25) {
  const ctrl = new AbortController();
  let pollTimer = null;
  const triggerAbort = () => {
    if (!ctrl.signal.aborted) ctrl.abort();
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  };
  const onCallerAbort = () => triggerAbort();
  const checkAborted = () => {
    try { return typeof isAbortedFn === 'function' ? Boolean(isAbortedFn()) : false; } catch (_) { return true; }
  };
  if (callerSignal?.aborted || checkAborted()) {
    triggerAbort();
  } else {
    if (callerSignal && typeof callerSignal.addEventListener === 'function') {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    if (typeof isAbortedFn === 'function') {
      pollTimer = setInterval(() => {
        if (checkAborted()) triggerAbort();
      }, pollMs);
      pollTimer.unref?.();
    }
  }
  const dispose = () => {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (callerSignal && typeof callerSignal.removeEventListener === 'function') {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  };
  return { signal: ctrl.signal, dispose };
}

/**
 * Normalizes `APP_PUBLIC_URL` into upstream TCP/TLS dial parameters targeting `/api/internal/db-bridge`.
 */
export function resolveDbBridgeWsUrl(appPublicUrl, bridgePath = DEFAULT_BRIDGE_PATH) {
  const raw = String(appPublicUrl || '').trim();
  if (!raw) throw new Error('APP_PUBLIC_URL is required to open the WebSocket database bridge.');
  let parsed;
  try { parsed = new URL(raw); } catch (_) {
    throw new Error(`Invalid APP_PUBLIC_URL for database bridge: ${redactCredentialSecrets(raw)}`);
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && proto !== 'http:' && proto !== 'wss:' && proto !== 'ws:') {
    throw new Error(`Unsupported APP_PUBLIC_URL protocol "${proto}" for database bridge.`);
  }
  const useTls = proto === 'https:' || proto === 'wss:';
  const defaultPort = useTls ? 443 : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  const hostHeader = port !== defaultPort ? `${parsed.hostname}:${port}` : parsed.hostname;
  const cleanPath = String(bridgePath || DEFAULT_BRIDGE_PATH).startsWith('/')
    ? String(bridgePath || DEFAULT_BRIDGE_PATH)
    : `/${bridgePath}`;
  return { useTls, protocol: useTls ? 'https:' : 'http:', hostname, port, hostHeader, path: cleanPath };
}

/**
 * Returns true if an HTTP status code represents a transient Cloudflare/origin edge failure
 * eligible for automatic retry (`502`, `503`, `504`, `520..530`).
 */
function isTransientUpgradeStatus(statusCode) {
  const s = Number(statusCode);
  return s === 502 || s === 503 || s === 504 || (s >= 520 && s <= 530);
}

/**
 * Parses an HTTP `Retry-After` header value (integer/float seconds or HTTP-date string)
 * into a safely clamped millisecond delay, returning `null` when absent or malformed.
 */
function parseRetryAfterMs(rawValue, { nowMs = Date.now(), maxDelayMs = DEFAULT_MAX_RETRY_AFTER_MS } = {}) {
  const clean = rawValue === undefined || rawValue === null ? '' : String(rawValue).trim();
  if (!clean) return null;
  const safeMax = Math.max(0, Number.isFinite(Number(maxDelayMs)) ? Number(maxDelayMs) : DEFAULT_MAX_RETRY_AFTER_MS);
  const parseSec = (s) => {
    const n = Number(s);
    return NON_NEG_FLOAT_RE.test(s) && Number.isFinite(n) ? Math.min(safeMax, Math.max(0, Math.ceil(n * 1000))) : null;
  };
  const directSec = parseSec(clean);
  if (directSec !== null) return directSec;
  if (!/[a-zA-Z]{3}/.test(clean)) return clean.includes(',') ? parseSec(clean.split(',')[0].trim()) : null;
  const targetMs = Date.parse(clean);
  if (!Number.isFinite(targetMs)) return null;
  const deltaMs = targetMs - nowMs;
  return deltaMs <= 0 ? 0 : Math.min(safeMax, Math.ceil(deltaMs));
}

function parseUpgradeResponseHead(headerText) {
  const lines = headerText.split('\r\n');
  const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/i.exec(lines[0] || '');
  if (!statusMatch) return { ok: false, statusCode: 0, headers: {} };
  const headers = {};
  for (let i = 1; i < lines.length; i++) {
    const colon = lines[i].indexOf(':');
    if (colon <= 0) continue;
    const k = lines[i].slice(0, colon).trim().toLowerCase();
    const v = lines[i].slice(colon + 1).trim();
    headers[k] = headers[k] ? `${headers[k]}, ${v}` : v;
  }
  return { ok: true, statusCode: Number(statusMatch[1]), headers };
}

function dialUpstreamOnce(target, apiSecretKey, { connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, rejectUnauthorized = true, signal = null } = {}) {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, statusCode: 0, retryable: false, reason: 'Local client disconnected.' });
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const wsKey = randomBytes(16).toString('base64');
    const expectedAccept = computeWebSocketAcceptKey(wsKey);
    let headBuf = Buffer.alloc(0);

    const upstream = target.useTls
      ? tls.connect({
        host: target.hostname,
        port: target.port,
        ...(net.isIP(target.hostname) === 0 ? { servername: target.hostname } : {}),
        rejectUnauthorized
      })
      : net.connect({ host: target.hostname, port: target.port });

    function onAbort() {
      finish({ ok: false, statusCode: 0, retryable: false, reason: 'Local client disconnected.' });
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      let handoffErrorGuard = null;
      if (result.ok) {
        handoffErrorGuard = () => { try { upstream.destroy(); } catch (_) {} };
        upstream.on('error', handoffErrorGuard);
      }
      upstream.off('data', onHandshakeData);
      upstream.off('error', onHandshakeError);
      upstream.off('close', onHandshakeClose);
      upstream.off('end', onHandshakeClose);
      if (!result.ok) {
        upstream.on('error', () => {});
        try { upstream.destroy(); } catch (_) {}
      }
      resolve(handoffErrorGuard ? { ...result, handoffErrorGuard } : result);
    }

    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => finish({ ok: false, statusCode: 0, retryable: true, reason: 'Upstream upgrade handshake timed out.' }), connectTimeoutMs);
    timer.unref?.();

    function onHandshakeError(err) {
      const code = String(err?.code || '');
      const retryable = TRANSIENT_NET_ERROR_CODES.has(code) || /timeout|hang up|reset/i.test(String(err?.message || ''));
      finish({ ok: false, statusCode: 0, retryable, reason: redactCredentialSecrets(err?.message || code || 'connect_error') });
    }
    function onHandshakeClose() {
      finish({ ok: false, statusCode: 0, retryable: true, reason: 'Upstream closed during HTTP 101 handshake.' });
    }

    function onHandshakeData(chunk) {
      if (settled) return;
      headBuf = headBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([headBuf, chunk]);
      const hdrEnd = headBuf.indexOf(CRLF_CRLF);
      if (hdrEnd === -1) {
        if (headBuf.length > MAX_HANDSHAKE_HEADER_BYTES) {
          finish({ ok: false, statusCode: 0, retryable: false, reason: 'Upgrade response headers exceeded 16 KiB limit.' });
        }
        return;
      }

      const parsed = parseUpgradeResponseHead(headBuf.subarray(0, hdrEnd).toString('latin1'));
      const trailing = headBuf.subarray(hdrEnd + 4);
      if (!parsed.ok) return finish({ ok: false, statusCode: 0, retryable: false, reason: 'Malformed HTTP status line from bridge.' });
      if (parsed.statusCode !== 101) {
        return finish({
          ok: false, statusCode: parsed.statusCode, retryable: isTransientUpgradeStatus(parsed.statusCode),
          retryAfterRaw: parsed.headers['retry-after'] || '', reason: `Bridge rejected upgrade with HTTP ${parsed.statusCode}.`
        });
      }

      const upgradeHdr = String(parsed.headers.upgrade || '').trim().toLowerCase();
      const connTokens = String(parsed.headers.connection || '').split(',').map((t) => t.trim().toLowerCase());
      const acceptHdr = String(parsed.headers['sec-websocket-accept'] || '').trim();
      if (upgradeHdr !== 'websocket' || !connTokens.includes('upgrade') || acceptHdr !== expectedAccept) {
        return finish({ ok: false, statusCode: 101, retryable: false, reason: 'Invalid WebSocket 101 headers or Sec-WebSocket-Accept mismatch.' });
      }

      upstream.pause();
      finish({ ok: true, statusCode: 101, upstream, trailing });
    }

    upstream.on('error', onHandshakeError);
    upstream.on('close', onHandshakeClose);
    upstream.on('end', onHandshakeClose);
    upstream.on('data', onHandshakeData);

    upstream.once(target.useTls ? 'secureConnect' : 'connect', () => {
      if (settled) return;
      upstream.setNoDelay(true);
      upstream.setKeepAlive(true, SOCKET_KEEPALIVE_DELAY_MS);
      upstream.write(
        `GET ${target.path} HTTP/1.1\r\nHost: ${target.hostHeader}\r\n` +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n` +
        `x-api-key: ${apiSecretKey}\r\nUser-Agent: pae-db-ws-tunnel/1.0\r\n\r\n`,
        'latin1'
      );
    });
  });
}

async function sleepRetryDelay(delayMs, signal, customSleepFn) {
  if (delayMs <= 0) return !signal?.aborted;
  if (signal?.aborted) return false;
  if (!customSleepFn) {
    try {
      await sleepAbortable(delayMs, signal, 'Local client disconnected.');
      return !signal?.aborted;
    } catch (_) {
      return false;
    }
  }
  let onAbort = null;
  try {
    const sleepPromise = Promise.resolve(customSleepFn(delayMs, signal));
    if (!signal || typeof signal.addEventListener !== 'function') {
      await sleepPromise;
      return !signal?.aborted;
    }
    const abortPromise = new Promise((resolve) => {
      onAbort = () => resolve('aborted');
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const outcome = await Promise.race([sleepPromise.then(() => 'slept'), abortPromise]);
    if (outcome === 'aborted') {
      sleepPromise.catch(() => {});
      return false;
    }
    return !signal.aborted;
  } finally {
    if (signal && onAbort && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

export async function dialUpstreamWithRetry(target, apiSecretKey, opts = {}, isAbortedFn = null) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const maxRetries = Math.max(0, Math.trunc(Number(safeOpts.maxRetries ?? DEFAULT_MAX_RETRIES)));
  const retryBaseDelayMs = Math.max(0, Number(safeOpts.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS));
  const maxRetryDelayMs = Math.max(0, Number(safeOpts.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_AFTER_MS));
  const customSleepFn = (typeof safeOpts.sleepFn === 'function' && safeOpts.sleepFn !== waitMs) ? safeOpts.sleepFn : null;
  const nowFn = typeof safeOpts.nowFn === 'function' ? safeOpts.nowFn : Date.now;
  const randomFn = typeof safeOpts.randomFn === 'function' ? safeOpts.randomFn : Math.random;
  const isAborted = typeof isAbortedFn === 'function' ? isAbortedFn : () => false;
  const abortCtrl = createDerivedAbortControl(safeOpts.signal || null, isAbortedFn);
  const abortedResult = () => ({ ok: false, statusCode: 0, retryable: false, reason: 'Local client disconnected.' });
  let lastResult = null;
  try {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (abortCtrl.signal.aborted || isAborted()) return abortedResult();
      lastResult = await dialUpstreamOnce(target, apiSecretKey, { ...safeOpts, signal: abortCtrl.signal });
      if (lastResult.ok || !lastResult.retryable || attempt >= maxRetries) return lastResult;
      if (abortCtrl.signal.aborted || isAborted()) return abortedResult();
      const retryAfterMs = lastResult.retryAfterRaw
        ? parseRetryAfterMs(lastResult.retryAfterRaw, { nowMs: nowFn(), maxDelayMs: maxRetryDelayMs })
        : null;
      const rawExpDelayMs = Math.min(maxRetryDelayMs, retryBaseDelayMs * (2 ** attempt));
      const jitterRatio = 0.5 + (0.5 * Math.max(0, Math.min(1, Number(randomFn()) || 0)));
      const expDelayMs = rawExpDelayMs > 0
        ? Math.min(maxRetryDelayMs, Math.max(1, Math.round(rawExpDelayMs * jitterRatio)))
        : 0;
      const delayMs = retryAfterMs !== null ? retryAfterMs : expDelayMs;
      if (delayMs > 0) {
        const slept = await sleepRetryDelay(delayMs, abortCtrl.signal, customSleepFn);
        if (!slept || abortCtrl.signal.aborted || isAborted()) return abortedResult();
      }
    }
    return lastResult;
  } finally {
    abortCtrl.dispose();
  }
}
