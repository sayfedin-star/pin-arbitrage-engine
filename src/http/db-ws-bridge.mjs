/**
 * src/http/db-ws-bridge.mjs
 *
 * Zero-Trust Machine-Only RFC 6455 WebSocket-to-PostgreSQL Raw HTTP Upgrade Bridge.
 * Attached strictly to `app.server.on('upgrade', ...)` (NEVER registered as a Fastify route,
 * preserving the clean non-Fastify WebSocket bridge contract).
 */

import net from 'node:net';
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
} from '../lib/ws-frame-codec.mjs';
import { hasMalformedRequestTarget, normalizeRawUrlPathForRouter } from '../lib/validators.mjs';
import {
  inspectAuthConfig,
  hasForbiddenQueryApiKey,
  verifyMachineApiKey
} from './auth-gate.mjs';
import {
  resolvePosInt,
  resolveNonNegInt,
  resolveLocalPgTarget,
  isForbiddenBrowserUpgrade,
  endSocketWithGuard,
  rejectUpgrade,
  validateWebSocketUpgradeHeaders
} from './db-ws-bridge-upgrade.mjs';

const DB_BRIDGE_PATH = '/api/internal/db-bridge';
const DEFAULT_MAX_BRIDGE_SOCKETS = 160;
const DEFAULT_SERVER_PING_INTERVAL_MS = WS_HEARTBEAT_INTERVAL_MS;
const DEFAULT_SERVER_WATCHDOG_MS = WS_HEARTBEAT_TIMEOUT_MS;
const DEFAULT_PG_CONNECT_TIMEOUT_MS = 5_000;
const SOCKET_KEEPALIVE_DELAY_MS = 15_000;
const DEFAULT_MAX_OUTBOUND_BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * Attaches the raw Node HTTP `upgrade` listener synchronously to `httpServer` for `/api/internal/db-bridge`.
 * Returns `{ getActiveCount, closeAll, detach }`.
 */
export function attachDbWsBridge(httpServer, {
  env = {},
  onActivity = null,
  maxSockets = undefined,
  pgHost = undefined,
  pgPort = undefined,
  pgConnectTimeoutMs = undefined,
  maxFrameBytes = undefined,
  maxChunkBytes = undefined,
  maxOutboundBufferBytes = undefined,
  pingIntervalMs = undefined,
  watchdogTimeoutMs = undefined,
  connectPgFn = net.connect
} = {}) {
  const effectiveMaxSockets = resolvePosInt(maxSockets ?? env?.DB_BRIDGE_MAX_SOCKETS, DEFAULT_MAX_BRIDGE_SOCKETS);
  const effectiveConnectTimeoutMs = resolvePosInt(pgConnectTimeoutMs ?? env?.DB_BRIDGE_PG_CONNECT_TIMEOUT_MS, DEFAULT_PG_CONNECT_TIMEOUT_MS);
  const effectiveMaxFrameBytes = resolvePosInt(maxFrameBytes ?? env?.DB_BRIDGE_MAX_FRAME_BYTES, WS_MAX_INBOUND_FRAME_BYTES);
  const effectiveMaxChunkBytes = resolvePosInt(maxChunkBytes ?? env?.DB_BRIDGE_MAX_CHUNK_BYTES, WS_MAX_OUTBOUND_CHUNK_BYTES);
  const effectiveMaxOutboundBufferBytes = resolvePosInt(
    maxOutboundBufferBytes ?? env?.DB_BRIDGE_MAX_OUTBOUND_BUFFER_BYTES,
    DEFAULT_MAX_OUTBOUND_BUFFER_BYTES
  );
  const effectivePingIntervalMs = resolveNonNegInt(pingIntervalMs ?? env?.DB_BRIDGE_PING_INTERVAL_MS, DEFAULT_SERVER_PING_INTERVAL_MS);
  const effectiveWatchdogMs = resolveNonNegInt(watchdogTimeoutMs ?? env?.DB_BRIDGE_WATCHDOG_TIMEOUT_MS, DEFAULT_SERVER_WATCHDOG_MS);

  let reservedSlots = 0;
  let isClosing = false;
  const activeClosers = new Set();
  const touchActivity = () => { if (typeof onActivity === 'function') onActivity(); };

  const handleUpgrade = (req, socket, head) => {
    if (!socket || socket.destroyed) return;
    // Permanent baseline error listener prevents uncaught EPIPE/ECONNRESET crashes across all lifecycle phases
    let onClientSocketError = () => { try { socket.destroy(); } catch (_) {} };
    socket.on('error', () => onClientSocketError());

    const rawUrl = String(req?.url || '/');
    if (hasMalformedRequestTarget(rawUrl)) {
      rejectUpgrade(socket, 400, 'Bad Request', 'BAD_REQUEST', 'Malformed request target.');
      return;
    }

    const qIdx = rawUrl.indexOf('?');
    const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    if (normalizeRawUrlPathForRouter(rawPath).toLowerCase() !== DB_BRIDGE_PATH) {
      rejectUpgrade(socket, 404, 'Not Found', 'NOT_FOUND', 'WebSocket upgrade endpoint not found.');
      return;
    }

    // Check 1: Strict browser & cookie-session rejection (HTTP 403)
    if (isForbiddenBrowserUpgrade(req)) {
      rejectUpgrade(socket, 403, 'Forbidden', 'FORBIDDEN', 'Database bridge is machine-only; browser sessions, Origin, and Sec-Fetch headers are forbidden.');
      return;
    }

    // Check 2: Reject query-string credentials & verify constant-time machine API key (fail closed)
    if (qIdx !== -1 && hasForbiddenQueryApiKey(new URLSearchParams(rawUrl.slice(qIdx + 1)))) {
      rejectUpgrade(socket, 401, 'Unauthorized', 'UNAUTHORIZED', 'Passing API keys in URL query string is forbidden.');
      return;
    }

    const authConfig = inspectAuthConfig(env);
    if (authConfig.misconfigured) {
      rejectUpgrade(socket, 503, 'Service Unavailable', 'AUTH_MISCONFIGURED', authConfig.misconfiguredReason || 'Server authentication is misconfigured.');
      return;
    }
    if (!authConfig.primaryApiKey && !authConfig.prevApiKey) {
      rejectUpgrade(socket, 401, 'Unauthorized', 'UNAUTHORIZED', 'Machine API key authentication must be configured for database bridge access.');
      return;
    }

    const keyRes = verifyMachineApiKey(req, env, authConfig);
    if (!keyRes.provided || !keyRes.matched) {
      rejectUpgrade(socket, 401, 'Unauthorized', 'UNAUTHORIZED', 'Unauthorized: valid x-api-key or Authorization Bearer token required.');
      return;
    }

    const wsHeaderCheck = validateWebSocketUpgradeHeaders(req);
    if (!wsHeaderCheck.ok) {
      rejectUpgrade(socket, 400, 'Bad Request', 'BAD_REQUEST', wsHeaderCheck.reason);
      return;
    }

    // Check 3: Pre-reserved concurrency cap (atomic before dialing local PostgreSQL)
    if (isClosing || reservedSlots >= effectiveMaxSockets) {
      rejectUpgrade(socket, 503, 'Service Unavailable', 'BRIDGE_CAPACITY_REACHED', 'Database WebSocket bridge capacity reached or shutting down.', 'Retry-After: 2\r\n');
      return;
    }

    reservedSlots += 1;
    touchActivity();

    // Check 4: Pause client socket immediately & connect to local PG BEFORE writing HTTP 101
    socket.pause();

    let cleanedUp = false;
    let upgraded = false;
    let closeFrameSent = false;
    let connectTimer = null;
    let pgSocket = null;
    let heartbeat = null;
    const isBufferExceeded = (s) => (Number(s?.writableLength) || 0) > effectiveMaxOutboundBufferBytes;

    const cleanup = (closeCode = null, closeReason = '') => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      if (heartbeat) { heartbeat.stop(); heartbeat = null; }
      activeClosers.delete(closeSession);
      reservedSlots = Math.max(0, reservedSlots - 1);
      touchActivity();

      if (pgSocket && !pgSocket.destroyed) {
        try { pgSocket.destroy(); } catch (_) {}
      }
      if (!socket.destroyed) {
        if (upgraded && closeCode !== null && !closeFrameSent && socket.writable && !isBufferExceeded(socket)) {
          closeFrameSent = true;
          endSocketWithGuard(socket, encodeWsCloseFrame(closeCode, closeReason, { mask: false }));
        } else {
          try { socket.destroy(); } catch (_) {}
        }
      }
    };

    function closeSession() {
      cleanup(WS_CLOSE_CODE.GOING_AWAY, 'Server shutting down');
    }
    activeClosers.add(closeSession);

    const onEarlyClientClose = () => cleanup();
    socket.once('close', onEarlyClientClose);
    onClientSocketError = () => cleanup();

    const pgTarget = resolveLocalPgTarget(env, { pgHost, pgPort });
    pgSocket = connectPgFn({ host: pgTarget.host, port: pgTarget.port });
    let onPgSocketError = () => { try { pgSocket.destroy(); } catch (_) {} };
    pgSocket.on('error', () => onPgSocketError());

    const failPreUpgrade = (reason) => {
      if (cleanedUp || upgraded) return;
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      socket.off('close', onEarlyClientClose);
      onClientSocketError = () => { try { socket.destroy(); } catch (_) {} };
      onPgSocketError = () => { try { pgSocket.destroy(); } catch (_) {} };
      if (pgSocket && !pgSocket.destroyed) {
        try { pgSocket.destroy(); } catch (_) {}
      }
      cleanedUp = true;
      activeClosers.delete(closeSession);
      reservedSlots = Math.max(0, reservedSlots - 1);
      touchActivity();
      rejectUpgrade(socket, 503, 'Service Unavailable', 'DB_UNAVAILABLE', reason || 'Local PostgreSQL upstream unavailable.', 'Retry-After: 2\r\n');
    };

    onPgSocketError = () => failPreUpgrade('Failed to connect to local PostgreSQL upstream.');
    connectTimer = setTimeout(() => failPreUpgrade('Timed out connecting to local PostgreSQL upstream.'), effectiveConnectTimeoutMs);
    connectTimer.unref?.();

    const onPreConnectClose = () => failPreUpgrade('Failed to connect to local PostgreSQL upstream.');
    pgSocket.once('close', onPreConnectClose);

    pgSocket.once('connect', () => {
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      pgSocket.off('close', onPreConnectClose);
      socket.off('close', onEarlyClientClose);
      onClientSocketError = () => cleanup();
      onPgSocketError = () => cleanup(WS_CLOSE_CODE.INTERNAL_ERROR, 'Upstream error');

      if (cleanedUp || isClosing || socket.destroyed || !socket.writable) {
        cleanup();
        return;
      }

      upgraded = true;
      socket.setNoDelay(true);
      socket.setKeepAlive(true, SOCKET_KEEPALIVE_DELAY_MS);
      pgSocket.setNoDelay(true);
      pgSocket.setKeepAlive(true, SOCKET_KEEPALIVE_DELAY_MS);

      const acceptKey = computeWebSocketAcceptKey(wsHeaderCheck.wsKey);
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
      );
      touchActivity();

      let pausedForOutboundDrain = false;

      if (effectivePingIntervalMs > 0 || effectiveWatchdogMs > 0) {
        heartbeat = createWsHeartbeat({
          sendPing: effectivePingIntervalMs > 0
            ? (payload) => {
              if (cleanedUp || socket.destroyed || !socket.writable || isBufferExceeded(socket)) {
                cleanup();
                return;
              }
              const ok = socket.write(encodeWsFrame(WS_OPCODE.PING, payload, { mask: false, fin: true }));
              if (isBufferExceeded(socket)) {
                cleanup();
                return;
              }
              if (!ok && pgSocket && !pgSocket.destroyed) {
                pgSocket.pause();
              }
            }
            : null,
          intervalMs: effectivePingIntervalMs,
          timeoutMs: effectiveWatchdogMs,
          onTimeout: () => cleanup(WS_CLOSE_CODE.GOING_AWAY, 'Idle peer watchdog timeout')
        });
      }

      const parser = new WsFrameParser({
        expectMasked: true,
        maxFrameBytes: effectiveMaxFrameBytes,
        onData(payload) {
          if (cleanedUp || !pgSocket || pgSocket.destroyed || !pgSocket.writable || isBufferExceeded(pgSocket)) {
            if (!socket.destroyed) socket.pause();
            cleanup();
            return false;
          }
          touchActivity();
          heartbeat?.markActivity();
          const ok = pgSocket.write(payload);
          if (isBufferExceeded(pgSocket)) {
            if (!socket.destroyed) socket.pause();
            cleanup();
            return false;
          }
          if (!ok) {
            if (!socket.destroyed) socket.pause();
            return false;
          }
          return true;
        },
        onPing(payload) {
          if (cleanedUp) return;
          if (socket.destroyed || !socket.writable || isBufferExceeded(socket)) {
            cleanup();
            return;
          }
          touchActivity();
          heartbeat?.markActivity();
          const ok = socket.write(encodeWsFrame(WS_OPCODE.PONG, payload, { mask: false, fin: true }));
          if (isBufferExceeded(socket)) {
            cleanup();
            return;
          }
          if (!ok) {
            pausedForOutboundDrain = true;
            if (!socket.destroyed) socket.pause();
            if (pgSocket && !pgSocket.destroyed) pgSocket.pause();
          }
        },
        onPong() {
          if (cleanedUp) return;
          touchActivity();
          heartbeat?.markActivity();
        },
        onClose(code) { cleanup(code, ''); },
        onProtocolError(code, reason) { cleanup(code, reason); }
      });

      pgSocket.on('drain', () => {
        if (cleanedUp) return;
        const canContinue = parser.resume();
        if (canContinue && !cleanedUp && !socket.destroyed && !pgSocket.writableNeedDrain && !pausedForOutboundDrain) {
          socket.resume();
        }
      });
      socket.on('drain', () => {
        if (cleanedUp) return;
        if (pgSocket && !pgSocket.destroyed) pgSocket.resume();
        if (pausedForOutboundDrain) {
          pausedForOutboundDrain = false;
          if (!socket.destroyed && !parser.paused && !pgSocket.writableNeedDrain) {
            socket.resume();
          }
        }
      });

      pgSocket.on('data', (chunk) => {
        if (cleanedUp || socket.destroyed || !socket.writable || isBufferExceeded(socket)) {
          if (pgSocket && !pgSocket.destroyed) pgSocket.pause();
          cleanup();
          return;
        }
        touchActivity();
        const ok = writeWsBinaryChunked(socket, chunk, { mask: false, maxChunkBytes: effectiveMaxChunkBytes });
        if (isBufferExceeded(socket)) {
          if (pgSocket && !pgSocket.destroyed) pgSocket.pause();
          cleanup();
          return;
        }
        if (!ok && !pgSocket.destroyed) pgSocket.pause();
      });

      socket.on('data', (chunk) => { if (!cleanedUp) parser.feed(chunk); });
      socket.on('close', () => cleanup());
      socket.on('end', () => cleanup());
      pgSocket.on('close', () => cleanup(WS_CLOSE_CODE.NORMAL, 'Upstream closed'));
      pgSocket.on('end', () => cleanup(WS_CLOSE_CODE.NORMAL, 'Upstream ended'));

      // Feed pipelined bytes received alongside HTTP Upgrade BEFORE resuming socket
      if (head && head.length > 0 && !cleanedUp) parser.feed(head);
      if (!cleanedUp && !socket.destroyed && !parser.paused && !pgSocket.writableNeedDrain && !pausedForOutboundDrain) socket.resume();
    });
  };

  if (httpServer && typeof httpServer.on === 'function') {
    httpServer.on('upgrade', handleUpgrade);
  }

  return {
    getActiveCount() { return reservedSlots; },
    closeAll() {
      isClosing = true;
      for (const closeFn of [...activeClosers]) closeFn();
    },
    detach() {
      isClosing = true;
      if (httpServer && typeof httpServer.off === 'function') httpServer.off('upgrade', handleUpgrade);
      for (const closeFn of [...activeClosers]) closeFn();
    }
  };
}
