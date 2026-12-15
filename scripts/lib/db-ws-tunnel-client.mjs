/**
 * scripts/lib/db-ws-tunnel-client.mjs
 *
 * Bare-Node zero-dependency loopback TCP -> RFC 6455 WS/WSS PostgreSQL tunnel client,
 * 8-byte PostgreSQL SSL wire handshake probe, loopback DSN detector, and secret redactor.
 * Imports ONLY Node built-ins + Layer-0 `src/lib/ws-frame-codec.mjs` (0 third-party deps).
 */

import { randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import {
  WS_OPCODE,
  WS_CLOSE_CODE,
  WS_MAX_OUTBOUND_CHUNK_BYTES,
  WS_MAX_INBOUND_FRAME_BYTES,
  WS_HEARTBEAT_INTERVAL_MS,
  WS_HEARTBEAT_TIMEOUT_MS,
  computeWebSocketAcceptKey,
  encodeWsFrame,
  encodeWsCloseFrame,
  writeWsBinaryChunked,
  WsFrameParser,
  createWsHeartbeat
} from '../../src/lib/ws-frame-codec.mjs';

export const PG_SSL_PROBE_PACKET = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);
export const DEFAULT_MAX_RETRY_AFTER_MS = 10_000;
const DEFAULT_BRIDGE_PATH = '/api/internal/db-bridge';
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 150;
const MAX_HANDSHAKE_HEADER_BYTES = 16 * 1024;
const SOCKET_KEEPALIVE_DELAY_MS = 15_000;
const CRLF_CRLF = Buffer.from('\r\n\r\n', 'latin1');
const NON_NEG_FLOAT_RE = /^\d+(?:\.\d+)?$/;
const TRANSIENT_NET_ERROR_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'EHOSTUNREACH'
]);

const waitMs = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

/**
 * Redacts credentials, tokens, and PostgreSQL DSNs from tunnel logs and diagnostics.
 */
export function redactTunnelSecrets(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[REDACTED_DATABASE_URL]')
    .replace(/(Bearer\s+)[A-Za-z0-9_.+/=-]{8,}/gi, '$1[REDACTED_TOKEN]')
    .replace(/\bibk_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_INSTABOX_KEY]')
    .replace(
      /\b((?:x-api-key|api_secret_key|api_secret_key_prev|cf_access_client_secret|cf-access-client-secret|tunnel_service_token_secret|instabox_api_key|ib_api_key|password|passwd|pwd|secret|token)\s*[=:]\s*)[^\s,;'"&]+/gi,
      '$1[REDACTED]'
    );
}

/**
 * Returns true if `host` refers to a local loopback interface (`127.0.0.0/8`, `localhost`, `::1`).
 */
export function isLoopbackHost(rawHost) {
  if (typeof rawHost !== 'string') return false;
  const h = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '::1' || h === '::ffff:127.0.0.1') return true;
  return net.isIPv4(h) && h.startsWith('127.');
}

/**
 * Detects whether a PostgreSQL `DATABASE_URL` targets local loopback (`127.x.y.z`, `localhost`, `::1`, `[::1]`).
 */
export function isLoopbackDatabaseUrl(dsn) {
  const clean = String(dsn || '').trim();
  if (!clean) return false;
  try { return isLoopbackHost(new URL(clean).hostname); } catch (_) { return false; }
}

/**
 * Extracts `{ host, port }` from a PostgreSQL DSN with safe loopback fallbacks.
 */
export function parseDatabaseTarget(dsn, fallbackHost = '127.0.0.1', fallbackPort = 5432) {
  const clean = String(dsn || '').trim();
  let host = fallbackHost;
  let port = fallbackPort;
  if (clean) {
    try {
      const parsed = new URL(clean);
      if (parsed.hostname) host = parsed.hostname.replace(/^\[|\]$/g, '');
      if (parsed.port) {
        const p = Number(parsed.port);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p;
      }
    } catch (_) {}
  }
  return { host: host || fallbackHost, port };
}

/**
 * Normalizes `APP_PUBLIC_URL` into upstream TCP/TLS dial parameters targeting `/api/internal/db-bridge`.
 */
export function resolveDbBridgeWsUrl(appPublicUrl, bridgePath = DEFAULT_BRIDGE_PATH) {
  const raw = String(appPublicUrl || '').trim();
  if (!raw) throw new Error('APP_PUBLIC_URL is required to open the WebSocket database bridge.');
  let parsed;
  try { parsed = new URL(raw); } catch (_) {
    throw new Error(`Invalid APP_PUBLIC_URL for database bridge: ${redactTunnelSecrets(raw)}`);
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
export function isTransientUpgradeStatus(statusCode) {
  const s = Number(statusCode);
  return s === 502 || s === 503 || s === 504 || (s >= 520 && s <= 530);
}

/**
 * Parses an HTTP `Retry-After` header value (integer/float seconds or HTTP-date string)
 * into a safely clamped millisecond delay, returning `null` when absent or malformed.
 */
export function parseRetryAfterMs(rawValue, { nowMs = Date.now(), maxDelayMs = DEFAULT_MAX_RETRY_AFTER_MS } = {}) {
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

/**
 * 8-byte PostgreSQL SSLRequest wire probe.
 * Resolves `true` ONLY if peer responds with ASCII `'N'` (`0x4e`) or `'S'` (`0x53`) within timeout.
 */
export function probePgWireHandshake(host = '127.0.0.1', port = 5432, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const sock = net.connect({ host, port });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { sock.destroy(); } catch (_) {}
      resolve(ok);
    };
    timer = setTimeout(() => done(false), Math.max(50, Number(timeoutMs) || 1500));
    timer.unref?.();

    sock.once('connect', () => { try { sock.write(PG_SSL_PROBE_PACKET); } catch (_) { done(false); } });
    sock.once('data', (buf) => done(Boolean(buf && buf.length === 1 && (buf[0] === 0x4e || buf[0] === 0x53))));
    sock.once('error', () => done(false));
    sock.once('end', () => done(false));
    sock.once('close', () => done(false));
  });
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

function dialUpstreamOnce(target, apiSecretKey, { connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, rejectUnauthorized = true } = {}) {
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

    function finish(result) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      let handoffErrorGuard = null;
      if (result.ok) {
        handoffErrorGuard = () => { try { upstream.destroy(); } catch (_) {} };
        upstream.on('error', handoffErrorGuard);
      }
      upstream.off('data', onHandshakeData);
      upstream.off('error', onHandshakeError);
      upstream.off('close', onHandshakeClose);
      upstream.off('end', onHandshakeClose);
      if (!result.ok) { try { upstream.destroy(); } catch (_) {} }
      resolve(handoffErrorGuard ? { ...result, handoffErrorGuard } : result);
    }

    timer = setTimeout(() => finish({ ok: false, statusCode: 0, retryable: true, reason: 'Upstream upgrade handshake timed out.' }), connectTimeoutMs);
    timer.unref?.();

    function onHandshakeError(err) {
      const code = String(err?.code || '');
      const retryable = TRANSIENT_NET_ERROR_CODES.has(code) || /timeout|hang up|reset/i.test(String(err?.message || ''));
      finish({ ok: false, statusCode: 0, retryable, reason: redactTunnelSecrets(err?.message || code || 'connect_error') });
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

async function dialUpstreamWithRetry(target, apiSecretKey, opts, isAbortedFn) {
  const maxRetries = Math.max(0, Math.trunc(Number(opts.maxRetries ?? DEFAULT_MAX_RETRIES)));
  const retryBaseDelayMs = Math.max(0, Number(opts.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS));
  const maxRetryDelayMs = Math.max(0, Number(opts.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_AFTER_MS));
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : waitMs;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  let lastResult = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (isAbortedFn()) return { ok: false, statusCode: 0, retryable: false, reason: 'Local client disconnected.' };
    lastResult = await dialUpstreamOnce(target, apiSecretKey, opts);
    if (lastResult.ok || !lastResult.retryable || attempt >= maxRetries) return lastResult;
    const retryAfterMs = lastResult.retryAfterRaw
      ? parseRetryAfterMs(lastResult.retryAfterRaw, { nowMs: nowFn(), maxDelayMs: maxRetryDelayMs })
      : null;
    const expDelayMs = Math.min(maxRetryDelayMs, retryBaseDelayMs * (2 ** attempt));
    const delayMs = retryAfterMs !== null ? retryAfterMs : expDelayMs;
    if (delayMs > 0) await sleepFn(delayMs);
  }
  return lastResult;
}

/**
 * Starts a local loopback TCP server mapping every accepted PostgreSQL TCP connection
 * 1-to-1 to a dedicated RFC 6455 WS/WSS connection to `<APP_PUBLIC_URL>/api/internal/db-bridge`.
 */
export async function createDbWsTunnelServer({
  host = '127.0.0.1',
  port = 5432,
  appPublicUrl,
  apiSecretKey,
  bridgePath = DEFAULT_BRIDGE_PATH,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  maxRetryDelayMs = DEFAULT_MAX_RETRY_AFTER_MS,
  heartbeatIntervalMs = WS_HEARTBEAT_INTERVAL_MS,
  heartbeatTimeoutMs = WS_HEARTBEAT_TIMEOUT_MS,
  maxFrameBytes = WS_MAX_INBOUND_FRAME_BYTES,
  maxChunkBytes = WS_MAX_OUTBOUND_CHUNK_BYTES,
  rejectUnauthorized = true,
  sleepFn = waitMs,
  nowFn = Date.now,
  logger = null
} = {}) {
  const cleanApiKey = String(apiSecretKey || '').trim();
  if (!cleanApiKey) throw new Error('API_SECRET_KEY is required to start the WebSocket database tunnel client.');
  const target = resolveDbBridgeWsUrl(appPublicUrl, bridgePath);
  const rawHost = String(host || '127.0.0.1').trim() || '127.0.0.1';
  const bindHost = rawHost === 'localhost' ? '127.0.0.1' : rawHost;
  const bindPort = Number.isInteger(Number(port)) && Number(port) >= 0 ? Number(port) : 5432;

  let closing = false;
  const activeClosers = new Set();

  const server = net.createServer((localSocket) => {
    localSocket.pause();
    localSocket.setNoDelay(true);
    localSocket.setKeepAlive(true, SOCKET_KEEPALIVE_DELAY_MS);
    if (closing) {
      localSocket.on('error', () => { try { localSocket.destroy(); } catch (_) {} });
      localSocket.destroy();
      return;
    }

    let cleanedUp = false;
    let closeSent = false;
    let upstream = null;
    let heartbeat = null;

    const cleanup = (sendCloseCode = null) => {
      if (cleanedUp) return;
      cleanedUp = true;
      activeClosers.delete(closeConn);
      if (heartbeat) { heartbeat.stop(); heartbeat = null; }
      if (upstream && !upstream.destroyed) {
        if (sendCloseCode !== null && !closeSent && upstream.writable) {
          closeSent = true;
          try {
            upstream.end(encodeWsCloseFrame(sendCloseCode, '', { mask: true }), () => { if (!upstream.destroyed) upstream.destroy(); });
            const guard = setTimeout(() => { if (!upstream.destroyed) upstream.destroy(); }, 250);
            guard.unref?.();
          } catch (_) { try { upstream.destroy(); } catch (_) {} }
        } else {
          try { upstream.destroy(); } catch (_) {}
        }
      }
      if (!localSocket.destroyed) { try { localSocket.destroy(); } catch (_) {} }
    };

    function closeConn() { cleanup(WS_CLOSE_CODE.GOING_AWAY); }
    activeClosers.add(closeConn);

    localSocket.on('close', () => cleanup(WS_CLOSE_CODE.NORMAL));
    localSocket.on('end', () => cleanup(WS_CLOSE_CODE.NORMAL));
    localSocket.on('error', () => cleanup(WS_CLOSE_CODE.NORMAL));

    dialUpstreamWithRetry(
      target, cleanApiKey, { connectTimeoutMs, maxRetries, retryBaseDelayMs, maxRetryDelayMs, rejectUnauthorized, sleepFn, nowFn },
      () => cleanedUp || closing || localSocket.destroyed
    ).then((res) => {
      if (cleanedUp || closing || localSocket.destroyed || (res?.upstream && (res.upstream.destroyed || res.upstream.readableEnded))) {
        if (res?.upstream && !res.upstream.destroyed) res.upstream.destroy();
        cleanup();
        return;
      }
      if (!res?.ok) {
        logger?.warn?.(`[db-ws-tunnel] Upstream bridge dial failed: ${redactTunnelSecrets(res?.reason || 'unknown')}`);
        cleanup();
        return;
      }

      upstream = res.upstream;
      upstream.on('error', () => cleanup());
      if (res.handoffErrorGuard) upstream.off('error', res.handoffErrorGuard);
      heartbeat = createWsHeartbeat({
        intervalMs: heartbeatIntervalMs,
        timeoutMs: heartbeatTimeoutMs,
        sendPing(payload) {
          if (!cleanedUp && upstream && !upstream.destroyed && upstream.writable) {
            upstream.write(encodeWsFrame(WS_OPCODE.PING, payload, { mask: true, fin: true }));
          }
        },
        onTimeout() {
          logger?.warn?.('[db-ws-tunnel] Dead-peer watchdog triggered; closing stale bridge socket.');
          cleanup(WS_CLOSE_CODE.GOING_AWAY);
        }
      });

      const parser = new WsFrameParser({
        expectMasked: false,
        maxFrameBytes,
        onData(payload) {
          if (cleanedUp) return;
          heartbeat?.markActivity();
          if (!localSocket.destroyed && localSocket.writable && !localSocket.write(payload) && !upstream.destroyed) {
            upstream.pause();
          }
        },
        onPing(payload) {
          if (cleanedUp) return;
          heartbeat?.markActivity();
          if (!upstream.destroyed && upstream.writable) {
            upstream.write(encodeWsFrame(WS_OPCODE.PONG, payload, { mask: true, fin: true }));
          }
        },
        onPong() { if (!cleanedUp) heartbeat?.markActivity(); },
        onClose(code) { cleanup(code); },
        onProtocolError(code) { cleanup(code); }
      });

      localSocket.on('drain', () => { if (!cleanedUp && upstream && !upstream.destroyed) upstream.resume(); });
      upstream.on('drain', () => { if (!cleanedUp && !localSocket.destroyed) localSocket.resume(); });
      localSocket.on('data', (chunk) => {
        if (cleanedUp || !upstream || upstream.destroyed || !upstream.writable) return;
        if (!writeWsBinaryChunked(upstream, chunk, { mask: true, maxChunkBytes }) && !localSocket.destroyed) localSocket.pause();
      });
      upstream.on('data', (chunk) => { if (!cleanedUp) parser.feed(chunk); });
      upstream.on('close', () => cleanup());
      upstream.on('end', () => cleanup());

      if (res.trailing && res.trailing.length > 0 && !cleanedUp) parser.feed(res.trailing);
      if (!cleanedUp && (upstream.destroyed || upstream.readableEnded)) { cleanup(); return; }
      if (!cleanedUp && !upstream.destroyed && !localSocket.writableNeedDrain) upstream.resume();
      if (!cleanedUp && !localSocket.destroyed && !upstream.writableNeedDrain) localSocket.resume();
    }).catch(() => cleanup());
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: bindHost, port: bindPort }, () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : bindPort;

  return {
    server,
    host: bindHost,
    port: actualPort,
    getActiveConnections: () => activeClosers.size,
    close: () => new Promise((resolve) => {
      if (closing) return resolve();
      closing = true;
      for (const closeFn of [...activeClosers]) closeFn();
      server.close(() => resolve());
    })
  };
}
