/**
 * src/lib/ws-frame-codec.mjs
 *
 * Layer-0 zero-dependency RFC 6455 binary WebSocket frame encoder, reusable masking
 * scratch pool, Ping/Pong heartbeat watchdog, and re-export of `WsFrameParser`.
 * Pure built-in Node core (`node:crypto` + `./ws-frame-parser.mjs` only).
 */

import { createHash, randomFillSync } from 'node:crypto';
import {
  WS_OPCODE,
  WS_CLOSE_CODE,
  WS_MAX_INBOUND_FRAME_BYTES,
  xorCopyPayload,
  WsFrameParser
} from './ws-frame-parser.mjs';

export {
  WS_OPCODE,
  WS_CLOSE_CODE,
  WS_MAX_INBOUND_FRAME_BYTES,
  WsFrameParser
};

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const EMPTY_BUF = Buffer.alloc(0);
const BASE64_16BYTE_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
const MAX_CONTROL_PAYLOAD_BYTES = 125;
const ENTROPY_POOL_BYTES = 4096;

export const WS_MAX_OUTBOUND_CHUNK_BYTES = 32 * 1024; // 32 KiB per binary frame
export const WS_HEARTBEAT_INTERVAL_MS = 25_000;
export const WS_HEARTBEAT_TIMEOUT_MS = 45_000;

// Reusable CSPRNG masking key scratch pool (amortizes randomFillSync across 1,024 frames)
const maskEntropyPool = Buffer.allocUnsafe(ENTROPY_POOL_BYTES);
let maskEntropyOffset = ENTROPY_POOL_BYTES;

function fillMaskKey4(target, offset) {
  if (maskEntropyOffset + 4 > ENTROPY_POOL_BYTES) {
    randomFillSync(maskEntropyPool, 0, ENTROPY_POOL_BYTES);
    maskEntropyOffset = 0;
  }
  target[offset] = maskEntropyPool[maskEntropyOffset];
  target[offset + 1] = maskEntropyPool[maskEntropyOffset + 1];
  target[offset + 2] = maskEntropyPool[maskEntropyOffset + 2];
  target[offset + 3] = maskEntropyPool[maskEntropyOffset + 3];
  maskEntropyOffset += 4;
}

/**
 * Computes RFC 6455 Sec-WebSocket-Accept header value for a valid Sec-WebSocket-Key.
 */
export function computeWebSocketAcceptKey(secWebSocketKey) {
  return createHash('sha1')
    .update(`${String(secWebSocketKey || '')}${WS_MAGIC_GUID}`, 'latin1')
    .digest('base64');
}

/**
 * Validates that `secWebSocketKey` is a canonical base64-encoded 16-byte nonce.
 */
export function isValidWebSocketKey(secWebSocketKey) {
  if (typeof secWebSocketKey !== 'string') return false;
  const trimmed = secWebSocketKey.trim();
  if (!BASE64_16BYTE_KEY_RE.test(trimmed)) return false;
  const decoded = Buffer.from(trimmed, 'base64');
  return decoded.length === 16 && decoded.toString('base64') === trimmed;
}

/**
 * Encodes a single RFC 6455 frame.
 * Optionally writes into a caller-supplied reusable `scratchBuf` when large enough.
 */
export function encodeWsFrame(opcode, payload = EMPTY_BUF, {
  mask = false,
  fin = true,
  maskKey = null,
  scratchBuf = null
} = {}) {
  const body = Buffer.isBuffer(payload)
    ? payload
    : (payload ? Buffer.from(payload) : EMPTY_BUF);
  const len = body.length;

  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen = 4;
  else if (len > 0xffff) headerLen = 10;

  const maskLen = mask ? 4 : 0;
  const totalLen = headerLen + maskLen + len;
  const out = (Buffer.isBuffer(scratchBuf) && scratchBuf.length >= totalLen)
    ? scratchBuf.subarray(0, totalLen)
    : Buffer.allocUnsafe(totalLen);

  out[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (len < 126) {
    out[1] = (mask ? 0x80 : 0x00) | len;
  } else if (len <= 0xffff) {
    out[1] = (mask ? 0x80 : 0x00) | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = (mask ? 0x80 : 0x00) | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }

  if (mask) {
    if (Buffer.isBuffer(maskKey) && maskKey.length >= 4) {
      out[headerLen] = maskKey[0];
      out[headerLen + 1] = maskKey[1];
      out[headerLen + 2] = maskKey[2];
      out[headerLen + 3] = maskKey[3];
    } else {
      fillMaskKey4(out, headerLen);
    }
    if (len > 0) {
      xorCopyPayload(
        body, 0, len, out, headerLen + 4,
        out[headerLen], out[headerLen + 1], out[headerLen + 2], out[headerLen + 3]
      );
    }
  } else if (len > 0) {
    body.copy(out, headerLen);
  }

  return out;
}

/**
 * Encodes an RFC 6455 Close control frame (opcode 0x08) with 2-byte status code + optional UTF-8 reason.
 */
export function encodeWsCloseFrame(code = WS_CLOSE_CODE.NORMAL, reason = '', { mask = false } = {}) {
  const safeCode = Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : WS_CLOSE_CODE.NORMAL;
  const reasonBuf = reason ? Buffer.from(String(reason), 'utf8').subarray(0, MAX_CONTROL_PAYLOAD_BYTES - 2) : EMPTY_BUF;
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
  payload.writeUInt16BE(safeCode, 0);
  if (reasonBuf.length > 0) reasonBuf.copy(payload, 2);
  return encodeWsFrame(WS_OPCODE.CLOSE, payload, { mask, fin: true });
}

function encodeWsFrameHeader(opcode, payloadLen, { fin = true } = {}) {
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (payloadLen < 126) {
    const hdr = Buffer.allocUnsafe(2);
    hdr[0] = b0;
    hdr[1] = payloadLen;
    return hdr;
  }
  if (payloadLen <= 0xffff) {
    const hdr = Buffer.allocUnsafe(4);
    hdr[0] = b0;
    hdr[1] = 126;
    hdr.writeUInt16BE(payloadLen, 2);
    return hdr;
  }
  const hdr = Buffer.allocUnsafe(10);
  hdr[0] = b0;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(payloadLen), 2);
  return hdr;
}

/**
 * Slices an outbound TCP buffer chunk into standalone unfragmented RFC 6455 binary frames
 * (`FIN=1`, opcode `0x02`) capped at `maxChunkBytes` (default 32 KiB) and writes to `socket`.
 * Uses zero-copy `cork() + write(header) + write(slice)` strictly for unmasked (`mask: false`)
 * server-to-client frames while preserving single-write-per-frame behavior for masked client frames.
 * Returns `false` if any underlying `socket.write(...)` signaled backpressure.
 */
export function writeWsBinaryChunked(socket, data, {
  mask = false,
  maxChunkBytes = WS_MAX_OUTBOUND_CHUNK_BYTES
} = {}) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || '');
  if (buf.length === 0) return true;
  const cap = Math.max(1, Math.trunc(Number(maxChunkBytes) || WS_MAX_OUTBOUND_CHUNK_BYTES));
  const useZeroCopyUnmasked = !mask;
  const shouldCork = (useZeroCopyUnmasked || buf.length > cap) && typeof socket.cork === 'function';
  let canContinue = true;

  if (shouldCork) socket.cork();
  try {
    for (let offset = 0; offset < buf.length; offset += cap) {
      const end = Math.min(buf.length, offset + cap);
      const slice = buf.subarray(offset, end);
      if (useZeroCopyUnmasked) {
        const header = encodeWsFrameHeader(WS_OPCODE.BINARY, slice.length, { fin: true });
        if (!socket.write(header)) canContinue = false;
        if (!socket.write(slice)) canContinue = false;
      } else {
        const frame = encodeWsFrame(WS_OPCODE.BINARY, slice, { mask: true, fin: true });
        if (!socket.write(frame)) canContinue = false;
      }
    }
  } finally {
    if (shouldCork && typeof socket.uncork === 'function') socket.uncork();
  }
  return canContinue;
}

/**
 * Creates a Ping interval + dead-peer watchdog controller.
 * Uses a single self-rescheduling `setTimeout` + `lastActivityMs` timestamp (0 timer syscalls
 * per frame on `markActivity()`, exact `timeoutMs` precision even when `sendPing === null`
 * or `intervalMs === 0`). Defaults to 25s Ping interval and 45s dead-peer watchdog timeout.
 */
export function createWsHeartbeat({
  sendPing = null,
  onTimeout = null,
  intervalMs = WS_HEARTBEAT_INTERVAL_MS,
  timeoutMs = WS_HEARTBEAT_TIMEOUT_MS
} = {}) {
  const safeInterval = Number(intervalMs);
  const safeTimeout = Number(timeoutMs);
  let stopped = false;
  let pingTimer = null;
  let watchdogTimer = null;
  let pingSeq = 0;
  let lastActivityMs = Date.now();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (watchdogTimer) { clearTimeout(watchdogTimer); watchdogTimer = null; }
  };

  const scheduleWatchdog = (delayMs) => {
    if (stopped || !(safeTimeout > 0)) return;
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      if (stopped) return;
      const remainingMs = (lastActivityMs + safeTimeout) - Date.now();
      if (remainingMs > 0) {
        scheduleWatchdog(remainingMs);
        return;
      }
      stop();
      onTimeout?.();
    }, Math.max(1, delayMs));
    watchdogTimer.unref?.();
  };

  const markActivity = () => {
    if (stopped) return;
    lastActivityMs = Date.now();
  };

  if (typeof sendPing === 'function' && safeInterval > 0) {
    pingTimer = setInterval(() => {
      if (stopped) return;
      pingSeq = (pingSeq + 1) >>> 0;
      const payload = Buffer.allocUnsafe(4);
      payload.writeUInt32BE(pingSeq, 0);
      sendPing(payload);
    }, safeInterval);
    pingTimer.unref?.();
  }

  scheduleWatchdog(safeTimeout);
  return { markActivity, stop };
}
