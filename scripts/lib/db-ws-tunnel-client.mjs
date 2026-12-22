/**
 * scripts/lib/db-ws-tunnel-client.mjs
 *
 * Bare-Node zero-dependency loopback TCP -> RFC 6455 WS/WSS PostgreSQL tunnel client,
 * 8-byte PostgreSQL SSL wire handshake probe, loopback DSN detector, and secret redactor.
 * Imports ONLY Node built-ins + Layer-0 `src/lib/ws-frame-codec.mjs` & `src/lib/ci-redaction.mjs` (0 third-party deps).
 */

import net from 'node:net';
import { redactCredentialSecrets } from '../../src/lib/ci-redaction.mjs';
import {
  WS_OPCODE,
  WS_CLOSE_CODE,
  WS_MAX_OUTBOUND_CHUNK_BYTES,
  WS_MAX_INBOUND_FRAME_BYTES,
  WS_HEARTBEAT_INTERVAL_MS,
  WS_HEARTBEAT_TIMEOUT_MS,
  encodeWsFrame,
  encodeWsCloseFrame,
  writeWsBinaryChunked,
  WsFrameParser,
  createWsHeartbeat
} from '../../src/lib/ws-frame-codec.mjs';
import {
  DEFAULT_BRIDGE_PATH,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_MAX_RETRY_AFTER_MS,
  SOCKET_KEEPALIVE_DELAY_MS,
  waitMs,
  resolveDbBridgeWsUrl,
  dialUpstreamWithRetry
} from './db-ws-tunnel-dialer.mjs';

const PG_SSL_PROBE_PACKET = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);
const DEFAULT_MAX_OUTBOUND_BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * Redacts credentials, tokens, and PostgreSQL DSNs from tunnel logs and diagnostics.
 */
export function redactTunnelSecrets(text) {
  return redactCredentialSecrets(text);
}

/**
 * Returns true if `host` refers to a local loopback interface (`127.0.0.0/8`, `localhost`, `::1`).
 */
function isLoopbackHost(rawHost) {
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
  maxOutboundBufferBytes = DEFAULT_MAX_OUTBOUND_BUFFER_BYTES,
  rejectUnauthorized = true,
  sleepFn = waitMs,
  nowFn = Date.now,
  dialUpstreamFn = dialUpstreamWithRetry,
  logger = null
} = {}) {
  const cleanApiKey = String(apiSecretKey || '').trim();
  if (!cleanApiKey) throw new Error('API_SECRET_KEY is required to start the WebSocket database tunnel client.');
  const target = resolveDbBridgeWsUrl(appPublicUrl, bridgePath);
  const rawHost = String(host || '127.0.0.1').trim() || '127.0.0.1';
  const bindHost = rawHost === 'localhost' ? '127.0.0.1' : rawHost;
  const bindPort = Number.isInteger(Number(port)) && Number(port) >= 0 ? Number(port) : 5432;
  const effectiveMaxOutboundBufferBytes = Math.max(1, Math.trunc(Number(maxOutboundBufferBytes) || DEFAULT_MAX_OUTBOUND_BUFFER_BYTES));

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
    const dialAbortCtrl = new AbortController();
    const isBufferExceeded = (s) => (Number(s?.writableLength) || 0) > effectiveMaxOutboundBufferBytes;

    const cleanup = (sendCloseCode = null) => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (!dialAbortCtrl.signal.aborted) dialAbortCtrl.abort();
      activeClosers.delete(closeConn);
      if (heartbeat) { heartbeat.stop(); heartbeat = null; }
      if (upstream && !upstream.destroyed) {
        if (sendCloseCode !== null && !closeSent && upstream.writable && !isBufferExceeded(upstream)) {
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

    dialUpstreamFn(
      target, cleanApiKey, { connectTimeoutMs, maxRetries, retryBaseDelayMs, maxRetryDelayMs, rejectUnauthorized, sleepFn, nowFn, signal: dialAbortCtrl.signal },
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
      let pausedForOutboundDrain = false;

      heartbeat = createWsHeartbeat({
        intervalMs: heartbeatIntervalMs,
        timeoutMs: heartbeatTimeoutMs,
        sendPing(payload) {
          if (cleanedUp || !upstream || upstream.destroyed || !upstream.writable || isBufferExceeded(upstream)) {
            cleanup();
            return;
          }
          const ok = upstream.write(encodeWsFrame(WS_OPCODE.PING, payload, { mask: true, fin: true }));
          if (isBufferExceeded(upstream)) {
            cleanup();
            return;
          }
          if (!ok && !localSocket.destroyed) localSocket.pause();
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
          if (cleanedUp || localSocket.destroyed || !localSocket.writable || isBufferExceeded(localSocket)) {
            if (upstream && !upstream.destroyed) upstream.pause();
            cleanup();
            return false;
          }
          heartbeat?.markActivity();
          const ok = localSocket.write(payload);
          if (isBufferExceeded(localSocket)) {
            if (upstream && !upstream.destroyed) upstream.pause();
            cleanup();
            return false;
          }
          if (!ok) {
            if (!upstream.destroyed) upstream.pause();
            return false;
          }
          return true;
        },
        onPing(payload) {
          if (cleanedUp) return;
          if (!upstream || upstream.destroyed || !upstream.writable || isBufferExceeded(upstream)) {
            cleanup();
            return;
          }
          heartbeat?.markActivity();
          const ok = upstream.write(encodeWsFrame(WS_OPCODE.PONG, payload, { mask: true, fin: true }));
          if (isBufferExceeded(upstream)) {
            cleanup();
            return;
          }
          if (!ok) {
            pausedForOutboundDrain = true;
            if (!upstream.destroyed) upstream.pause();
            if (!localSocket.destroyed) localSocket.pause();
          }
        },
        onPong() { if (!cleanedUp) heartbeat?.markActivity(); },
        onClose(code) { cleanup(code); },
        onProtocolError(code) { cleanup(code); }
      });

      localSocket.on('drain', () => {
        if (cleanedUp) return;
        const canContinue = parser.resume();
        if (canContinue && !cleanedUp && upstream && !upstream.destroyed && !localSocket.writableNeedDrain && !pausedForOutboundDrain) {
          upstream.resume();
        }
      });
      upstream.on('drain', () => {
        if (cleanedUp) return;
        if (!localSocket.destroyed) localSocket.resume();
        if (pausedForOutboundDrain) {
          pausedForOutboundDrain = false;
          if (upstream && !upstream.destroyed && !parser.paused && !localSocket.writableNeedDrain) {
            upstream.resume();
          }
        }
      });
      localSocket.on('data', (chunk) => {
        if (cleanedUp || !upstream || upstream.destroyed || !upstream.writable || isBufferExceeded(upstream)) {
          if (!localSocket.destroyed) localSocket.pause();
          cleanup();
          return;
        }
        const ok = writeWsBinaryChunked(upstream, chunk, { mask: true, maxChunkBytes });
        if (isBufferExceeded(upstream)) {
          if (!localSocket.destroyed) localSocket.pause();
          cleanup();
          return;
        }
        if (!ok && !localSocket.destroyed) localSocket.pause();
      });
      upstream.on('data', (chunk) => { if (!cleanedUp) parser.feed(chunk); });
      upstream.on('close', () => cleanup());
      upstream.on('end', () => cleanup());

      if (res.trailing && res.trailing.length > 0 && !cleanedUp) parser.feed(res.trailing);
      if (!cleanedUp && (upstream.destroyed || upstream.readableEnded)) { cleanup(); return; }
      if (!cleanedUp && !upstream.destroyed && !parser.paused && !localSocket.writableNeedDrain && !pausedForOutboundDrain) upstream.resume();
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
