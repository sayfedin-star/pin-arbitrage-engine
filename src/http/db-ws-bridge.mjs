/**
 * src/http/db-ws-bridge.mjs
 *
 * Zero-Trust Machine-Only RFC 6455 WebSocket-to-PostgreSQL Raw HTTP Upgrade Bridge.
 * Attached strictly to `app.server.on('upgrade', ...)` (NEVER registered as a Fastify route,
 * preserving the exact 177 primary non-HEAD HTTP route contract).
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
  isValidWebSocketKey,
  encodeWsFrame,
  encodeWsCloseFrame,
  writeWsBinaryChunked,
  WsFrameParser,
  createWsHeartbeat
} from '../lib/ws-frame-codec.mjs';
import { hasMalformedRequestTarget, normalizeRawUrlPathForRouter } from '../lib/validators.mjs';
import {
  isBrowserSessionRequest,
  inspectAuthConfig,
  hasForbiddenQueryApiKey,
  verifyMachineApiKey
} from './auth-gate.mjs';

export const DB_BRIDGE_PATH = '/api/internal/db-bridge';
export const DEFAULT_MAX_BRIDGE_SOCKETS = 160;
export const DEFAULT_SERVER_PING_INTERVAL_MS = WS_HEARTBEAT_INTERVAL_MS;
export const DEFAULT_SERVER_WATCHDOG_MS = WS_HEARTBEAT_TIMEOUT_MS;

const DEFAULT_PG_HOST = '127.0.0.1';
const DEFAULT_PG_PORT = 5432;
const DEFAULT_PG_CONNECT_TIMEOUT_MS = 5_000;
const SOCKET_KEEPALIVE_DELAY_MS = 15_000;

function findHeaderValue(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const target = name.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(headers, target) && headers[target] !== undefined) {
    return headers[target];
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target && headers[key] !== undefined) return headers[key];
  }
  return undefined;
}

function readHeader(headers, name) {
  const val = findHeaderValue(headers, name);
  if (Array.isArray(val)) return val.join(', ');
  return val !== undefined && val !== null ? String(val) : '';
}

function hasHeader(headers, name) {
  return findHeaderValue(headers, name) !== undefined;
}

const resolvePosInt = (raw, fallback) => { const n = Math.trunc(Number(raw)); return Number.isFinite(n) && n >= 1 ? n : fallback; };
const resolveNonNegInt = (raw, fallback) => {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

/**
 * Resolves the local PostgreSQL TCP target (`127.0.0.1:5432` default,
 * `DATABASE_URL` host/port, or explicit `DB_BRIDGE_PG_HOST` / `DB_BRIDGE_PG_PORT` override).
 */
export function resolveLocalPgTarget(env = {}, opts = {}) {
  const explicitHost = String(opts.pgHost ?? env?.DB_BRIDGE_PG_HOST ?? '').trim();
  const explicitPort = opts.pgPort ?? env?.DB_BRIDGE_PG_PORT;
  let host = explicitHost || DEFAULT_PG_HOST;
  let port = resolvePosInt(explicitPort, 0);

  if (!explicitHost || !port) {
    const rawDsn = String(opts.databaseUrl ?? env?.DATABASE_URL ?? '').trim();
    if (rawDsn) {
      try {
        const parsed = new URL(rawDsn);
        if (!explicitHost && parsed.hostname) host = parsed.hostname.replace(/^\[|\]$/g, '');
        if (!port && parsed.port) {
          const parsedPort = Number(parsed.port);
          if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) port = parsedPort;
        }
      } catch (_) {}
    }
  }
  return {
    host: host.replace(/^\[|\]$/g, '') || DEFAULT_PG_HOST,
    port: port >= 1 && port <= 65535 ? port : DEFAULT_PG_PORT
  };
}

/**
 * Check 1: Browser & cookie-session upgrade detector.
 * Rejects any cookie-authenticated request (`pae_shield_auth` / `pae_session` /
 * `x-pae-edge-auth: cookie`), ANY `Origin` header, or ANY `Sec-Fetch-*` header.
 */
export function isForbiddenBrowserUpgrade(req) {
  if (!req || typeof req !== 'object') return true;
  if (isBrowserSessionRequest(req)) return true;
  const headers = req.headers || {};
  if (hasHeader(headers, 'origin')) return true;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase().startsWith('sec-fetch-')) return true;
  }
  return false;
}

function endSocketWithGuard(socket, payload) {
  try {
    socket.end(payload, () => { if (!socket.destroyed) socket.destroy(); });
    const guard = setTimeout(() => { if (!socket.destroyed) socket.destroy(); }, 250);
    guard.unref?.();
  } catch (_) {
    try { socket.destroy(); } catch (_) {}
  }
}

function rejectUpgrade(socket, statusCode, statusText, errorCode, message, extraHeaders = '') {
  if (!socket || socket.destroyed) return;
  const body = JSON.stringify({ success: false, error: errorCode, message });
  const raw =
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
    'Content-Type: application/json; charset=utf-8\r\n' +
    'Cache-Control: private, no-store, no-cache, must-revalidate\r\n' +
    'Connection: close\r\n' +
    `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n` +
    extraHeaders +
    '\r\n' +
    body;
  endSocketWithGuard(socket, raw);
}

function validateWebSocketUpgradeHeaders(req) {
  if (String(req.method || 'GET').toUpperCase() !== 'GET') {
    return { ok: false, reason: 'WebSocket upgrade requires HTTP GET.' };
  }
  if (readHeader(req.headers, 'upgrade').trim().toLowerCase() !== 'websocket') {
    return { ok: false, reason: 'Missing or invalid Upgrade: websocket header.' };
  }
  const connTokens = readHeader(req.headers, 'connection').split(',').map((t) => t.trim().toLowerCase());
  if (!connTokens.includes('upgrade')) {
    return { ok: false, reason: 'Missing Connection: Upgrade header.' };
  }
  if (readHeader(req.headers, 'sec-websocket-version').trim() !== '13') {
    return { ok: false, reason: 'Unsupported Sec-WebSocket-Version (expected 13).' };
  }
  const wsKey = readHeader(req.headers, 'sec-websocket-key').trim();
  if (!isValidWebSocketKey(wsKey)) {
    return { ok: false, reason: 'Missing or malformed Sec-WebSocket-Key header.' };
  }
  return { ok: true, wsKey };
}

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
  pingIntervalMs = undefined,
  watchdogTimeoutMs = undefined
} = {}) {
  const effectiveMaxSockets = resolvePosInt(maxSockets ?? env?.DB_BRIDGE_MAX_SOCKETS, DEFAULT_MAX_BRIDGE_SOCKETS);
  const effectiveConnectTimeoutMs = resolvePosInt(pgConnectTimeoutMs ?? env?.DB_BRIDGE_PG_CONNECT_TIMEOUT_MS, DEFAULT_PG_CONNECT_TIMEOUT_MS);
  const effectiveMaxFrameBytes = resolvePosInt(maxFrameBytes ?? env?.DB_BRIDGE_MAX_FRAME_BYTES, WS_MAX_INBOUND_FRAME_BYTES);
  const effectiveMaxChunkBytes = resolvePosInt(maxChunkBytes ?? env?.DB_BRIDGE_MAX_CHUNK_BYTES, WS_MAX_OUTBOUND_CHUNK_BYTES);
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
        if (upgraded && closeCode !== null && !closeFrameSent && socket.writable) {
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
    pgSocket = net.connect({ host: pgTarget.host, port: pgTarget.port });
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

      if (effectivePingIntervalMs > 0 || effectiveWatchdogMs > 0) {
        heartbeat = createWsHeartbeat({
          sendPing: effectivePingIntervalMs > 0
            ? (payload) => {
              if (!cleanedUp && !socket.destroyed && socket.writable) {
                socket.write(encodeWsFrame(WS_OPCODE.PING, payload, { mask: false, fin: true }));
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
          if (cleanedUp || pgSocket.destroyed || !pgSocket.writable) return false;
          touchActivity();
          heartbeat?.markActivity();
          if (!pgSocket.write(payload)) {
            if (!socket.destroyed) socket.pause();
            return false;
          }
          return true;
        },
        onPing(payload) {
          if (cleanedUp) return;
          touchActivity();
          heartbeat?.markActivity();
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeWsFrame(WS_OPCODE.PONG, payload, { mask: false, fin: true }));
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
        if (canContinue && !cleanedUp && !socket.destroyed && !pgSocket.writableNeedDrain) {
          socket.resume();
        }
      });
      socket.on('drain', () => { if (!cleanedUp && !pgSocket.destroyed) pgSocket.resume(); });

      pgSocket.on('data', (chunk) => {
        if (cleanedUp || socket.destroyed || !socket.writable) return;
        touchActivity();
        const ok = writeWsBinaryChunked(socket, chunk, { mask: false, maxChunkBytes: effectiveMaxChunkBytes });
        if (!ok && !pgSocket.destroyed) pgSocket.pause();
      });

      socket.on('data', (chunk) => { if (!cleanedUp) parser.feed(chunk); });
      socket.on('close', () => cleanup());
      socket.on('end', () => cleanup());
      pgSocket.on('close', () => cleanup(WS_CLOSE_CODE.NORMAL, 'Upstream closed'));
      pgSocket.on('end', () => cleanup(WS_CLOSE_CODE.NORMAL, 'Upstream ended'));

      // Feed pipelined bytes received alongside HTTP Upgrade BEFORE resuming socket
      if (head && head.length > 0 && !cleanedUp) parser.feed(head);
      if (!cleanedUp && !socket.destroyed && !parser.paused && !pgSocket.writableNeedDrain) socket.resume();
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
