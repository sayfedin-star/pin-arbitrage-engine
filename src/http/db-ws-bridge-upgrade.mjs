/**
 * src/http/db-ws-bridge-upgrade.mjs
 *
 * Pure HTTP upgrade header validation, browser-session rejection, local PostgreSQL
 * target resolution, and raw TCP rejection writers for `src/http/db-ws-bridge.mjs`.
 */

import { isValidWebSocketKey } from '../lib/ws-frame-codec.mjs';
import { isBrowserSessionRequest } from './auth-gate.mjs';

const DEFAULT_PG_HOST = '127.0.0.1';
const DEFAULT_PG_PORT = 5432;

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

export const resolvePosInt = (raw, fallback) => {
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
};

export const resolveNonNegInt = (raw, fallback) => {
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

export function endSocketWithGuard(socket, payload) {
  try {
    socket.end(payload, () => { if (!socket.destroyed) socket.destroy(); });
    const guard = setTimeout(() => { if (!socket.destroyed) socket.destroy(); }, 250);
    guard.unref?.();
  } catch (_) {
    try { socket.destroy(); } catch (_) {}
  }
}

export function rejectUpgrade(socket, statusCode, statusText, errorCode, message, extraHeaders = '') {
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

export function validateWebSocketUpgradeHeaders(req) {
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
