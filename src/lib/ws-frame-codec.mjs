/**
 * src/lib/ws-frame-codec.mjs
 *
 * Layer-0 zero-dependency RFC 6455 binary WebSocket frame codec, sticky-buffer
 * cursor parser, reusable masking scratch pool, and Ping/Pong heartbeat watchdog.
 * Zero upward imports (`node:crypto` + `Buffer` only).
 */

import { createHash, randomFillSync } from 'node:crypto';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const EMPTY_BUF = Buffer.alloc(0);
const BASE64_16BYTE_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
const MAX_CONTROL_PAYLOAD_BYTES = 125;
const SHRINK_BUFFER_THRESHOLD = 256 * 1024;
const ENTROPY_POOL_BYTES = 4096;

export const WS_OPCODE = Object.freeze({
  CONTINUATION: 0x00,
  TEXT: 0x01,
  BINARY: 0x02,
  CLOSE: 0x08,
  PING: 0x09,
  PONG: 0x0a
});

export const WS_CLOSE_CODE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED_DATA: 1003,
  MESSAGE_TOO_BIG: 1009,
  INTERNAL_ERROR: 1011
});

export const WS_MAX_OUTBOUND_CHUNK_BYTES = 32 * 1024; // 32 KiB per binary frame
export const WS_MAX_INBOUND_FRAME_BYTES = 4 * 1024 * 1024; // 4 MiB memory-safety cap
export const WS_HEARTBEAT_INTERVAL_MS = 25_000;
export const WS_HEARTBEAT_TIMEOUT_MS = 45_000;

const VALID_OPCODES = new Set([
  WS_OPCODE.CONTINUATION,
  WS_OPCODE.TEXT,
  WS_OPCODE.BINARY,
  WS_OPCODE.CLOSE,
  WS_OPCODE.PING,
  WS_OPCODE.PONG
]);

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

function xorCopyPayload(src, srcStart, srcEnd, dst, dstOffset, m0, m1, m2, m3) {
  const len = srcEnd - srcStart;
  let i = 0;
  const limit4 = len - 3;
  for (; i < limit4; i += 4) {
    dst[dstOffset + i] = src[srcStart + i] ^ m0;
    dst[dstOffset + i + 1] = src[srcStart + i + 1] ^ m1;
    dst[dstOffset + i + 2] = src[srcStart + i + 2] ^ m2;
    dst[dstOffset + i + 3] = src[srcStart + i + 3] ^ m3;
  }
  for (; i < len; i++) {
    const maskByte = (i & 3) === 0 ? m0 : ((i & 3) === 1 ? m1 : ((i & 3) === 2 ? m2 : m3));
    dst[dstOffset + i] = src[srcStart + i] ^ maskByte;
  }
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

/**
 * Slices an outbound TCP buffer chunk into standalone unfragmented RFC 6455 binary frames
 * (`FIN=1`, opcode `0x02`) capped at `maxChunkBytes` (default 32 KiB) and writes to `socket`.
 * Returns `false` if any underlying `socket.write(...)` signaled backpressure.
 */
export function writeWsBinaryChunked(socket, data, {
  mask = false,
  maxChunkBytes = WS_MAX_OUTBOUND_CHUNK_BYTES
} = {}) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || '');
  if (buf.length === 0) return true;
  const cap = Math.max(1, Math.trunc(Number(maxChunkBytes) || WS_MAX_OUTBOUND_CHUNK_BYTES));
  const multiFrame = buf.length > cap;
  let canContinue = true;

  if (multiFrame && typeof socket.cork === 'function') socket.cork();
  try {
    for (let offset = 0; offset < buf.length; offset += cap) {
      const end = Math.min(buf.length, offset + cap);
      const slice = buf.subarray(offset, end);
      const frame = encodeWsFrame(WS_OPCODE.BINARY, slice, { mask, fin: true });
      if (!socket.write(frame)) canContinue = false;
    }
  } finally {
    if (multiFrame && typeof socket.uncork === 'function') socket.uncork();
  }
  return canContinue;
}

/**
 * Sticky-buffer offset-cursor RFC 6455 frame parser.
 * Handles arbitrary split/coalesced TCP segments in O(n) amortized time with
 * strict 4 MiB frame cap (`1009`), mandatory mask checks (`1002`), continuation
 * frames (`0x00`), Ping/Pong (`0x09`/`0x0A`), and Close (`0x08`).
 */
export class WsFrameParser {
  constructor({
    expectMasked = true,
    maxFrameBytes = WS_MAX_INBOUND_FRAME_BYTES,
    onData = null,
    onPing = null,
    onPong = null,
    onClose = null,
    onProtocolError = null
  } = {}) {
    this.expectMasked = Boolean(expectMasked);
    this.maxFrameBytes = Math.max(125, Math.trunc(Number(maxFrameBytes) || WS_MAX_INBOUND_FRAME_BYTES));
    this.onData = typeof onData === 'function' ? onData : null;
    this.onPing = typeof onPing === 'function' ? onPing : null;
    this.onPong = typeof onPong === 'function' ? onPong : null;
    this.onClose = typeof onClose === 'function' ? onClose : null;
    this.onProtocolError = typeof onProtocolError === 'function' ? onProtocolError : null;

    this.buf = EMPTY_BUF;
    this.offset = 0;
    this.length = 0;
    this.inFragmentedMessage = false;
    this.fragmentedMessageBytes = 0;
    this.closed = false;
  }

  _appendChunk(chunk) {
    const unread = this.length - this.offset;
    const needed = unread + chunk.length;
    if (this.buf.length - this.length >= chunk.length) {
      chunk.copy(this.buf, this.length);
      this.length += chunk.length;
      return;
    }
    if (this.buf.length >= needed) {
      if (unread > 0) this.buf.copy(this.buf, 0, this.offset, this.length);
      this.offset = 0;
      chunk.copy(this.buf, unread);
      this.length = needed;
      return;
    }
    let nextCap = Math.max(4096, this.buf.length || 4096);
    while (nextCap < needed) nextCap *= 2;
    const grown = Buffer.allocUnsafe(nextCap);
    if (unread > 0) this.buf.copy(grown, 0, this.offset, this.length);
    chunk.copy(grown, unread);
    this.buf = grown;
    this.offset = 0;
    this.length = needed;
  }

  _failProtocol(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.inFragmentedMessage = false;
    this.fragmentedMessageBytes = 0;
    this.buf = EMPTY_BUF;
    this.offset = 0;
    this.length = 0;
    this.onProtocolError?.(code, reason);
  }

  _parseRange(source, startPos, endPos) {
    let pos = startPos;
    while (!this.closed && endPos - pos >= 2) {
      const avail = endPos - pos;
      const b0 = source[pos];
      const b1 = source[pos + 1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      if (rsv !== 0) {
        this._failProtocol(WS_CLOSE_CODE.PROTOCOL_ERROR, 'Non-zero RSV bits');
        return endPos;
      }
      if (!VALID_OPCODES.has(opcode)) {
        this._failProtocol(WS_CLOSE_CODE.PROTOCOL_ERROR, `Unsupported opcode 0x${opcode.toString(16)}`);
        return endPos;
      }
      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || len7 > MAX_CONTROL_PAYLOAD_BYTES)) {
        this._failProtocol(WS_CLOSE_CODE.PROTOCOL_ERROR, 'Invalid control frame');
        return endPos;
      }
      if (masked !== this.expectMasked) {
        this._failProtocol(
          WS_CLOSE_CODE.PROTOCOL_ERROR,
          this.expectMasked ? 'Unmasked client frame rejected' : 'Masked server frame rejected'
        );
        return endPos;
      }

      let headerLen = 2;
      let payloadLen = len7;
      if (len7 === 126) {
        if (avail < 4) break;
        payloadLen = source.readUInt16BE(pos + 2);
        headerLen = 4;
      } else if (len7 === 127) {
        if (avail < 10) break;
        const hi = source.readUInt32BE(pos + 2);
        const lo = source.readUInt32BE(pos + 6);
        if ((hi & 0x80000000) !== 0) {
          this._failProtocol(WS_CLOSE_CODE.PROTOCOL_ERROR, 'Invalid 64-bit length MSB');
          return endPos;
        }
        payloadLen = hi * 4294967296 + lo;
        headerLen = 10;
      }

      if (payloadLen > this.maxFrameBytes) {
        this._failProtocol(WS_CLOSE_CODE.MESSAGE_TOO_BIG, `Frame exceeds ${this.maxFrameBytes} byte cap`);
        return endPos;
      }

      if (!isControl) {
        if (opcode === WS_OPCODE.CONTINUATION) {
          if (!this.inFragmentedMessage) {
            this._failProtocol(WS_CLOSE_CODE.PROTOCOL_ERROR, 'Unexpected continuation frame');
            return endPos;
          }
          if (this.fragmentedMessageBytes + payloadLen > this.maxFrameBytes) {
            this._failProtocol(WS_CLOSE_CODE.MESSAGE_TOO_BIG, `Fragmented message exceeds ${this.maxFrameBytes} byte cap`);
            return endPos;
          }
        } else if (this.inFragmentedMessage) {
          this._failProtocol(WS_CLOSE_CODE.PROTOCOL_ERROR, 'Expected continuation frame');
          return endPos;
        }
      }

      const maskLen = masked ? 4 : 0;
      const frameTotal = headerLen + maskLen + payloadLen;
      if (avail < frameTotal) break;

      if (!isControl) {
        if (opcode === WS_OPCODE.CONTINUATION) {
          if (fin) {
            this.inFragmentedMessage = false;
            this.fragmentedMessageBytes = 0;
          } else {
            this.fragmentedMessageBytes += payloadLen;
          }
        } else if (!fin) {
          this.inFragmentedMessage = true;
          this.fragmentedMessageBytes = payloadLen;
        }
      }

      const payloadStart = pos + headerLen + maskLen;
      let payload = EMPTY_BUF;
      if (payloadLen > 0) {
        payload = Buffer.allocUnsafe(payloadLen);
        if (masked) {
          xorCopyPayload(
            source, payloadStart, payloadStart + payloadLen, payload, 0,
            source[pos + headerLen],
            source[pos + headerLen + 1],
            source[pos + headerLen + 2],
            source[pos + headerLen + 3]
          );
        } else {
          source.copy(payload, 0, payloadStart, payloadStart + payloadLen);
        }
      }

      pos += frameTotal;

      if (opcode === WS_OPCODE.BINARY || opcode === WS_OPCODE.TEXT || opcode === WS_OPCODE.CONTINUATION) {
        if (payload.length > 0) this.onData?.(payload);
      } else if (opcode === WS_OPCODE.PING) {
        this.onPing?.(payload);
      } else if (opcode === WS_OPCODE.PONG) {
        this.onPong?.(payload);
      } else if (opcode === WS_OPCODE.CLOSE) {
        if (payload.length === 1) {
          this._failProtocol(WS_CLOSE_CODE.PROTOCOL_ERROR, 'Invalid 1-byte close payload');
          return endPos;
        }
        const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : WS_CLOSE_CODE.NORMAL;
        const closeReason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.closed = true;
        this.onClose?.(closeCode, closeReason);
        return pos;
      }
    }
    return pos;
  }

  feed(chunk) {
    if (this.closed || !chunk || chunk.length === 0) return;
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

    // Fast path: zero-copy parse directly from incoming chunk when sticky buffer is empty
    if (this.length === this.offset) {
      this.offset = 0;
      this.length = 0;
      const consumed = this._parseRange(input, 0, input.length);
      if (!this.closed && consumed < input.length) {
        this._appendChunk(input.subarray(consumed));
      }
      return;
    }

    this._appendChunk(input);
    this.offset = this._parseRange(this.buf, this.offset, this.length);

    if (this.closed || this.offset >= this.length) {
      this.offset = 0;
      this.length = 0;
      if (this.buf.length > SHRINK_BUFFER_THRESHOLD) {
        this.buf = EMPTY_BUF;
      }
    } else if (this.offset > 0 && this.offset >= (this.buf.length >> 1)) {
      const rem = this.length - this.offset;
      this.buf.copy(this.buf, 0, this.offset, this.length);
      this.offset = 0;
      this.length = rem;
    }
  }
}

/**
 * Creates a Ping interval + dead-peer watchdog controller.
 * Defaults to 25s Ping interval and 45s dead-peer watchdog timeout.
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

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (watchdogTimer) { clearTimeout(watchdogTimer); watchdogTimer = null; }
  };

  const armWatchdog = () => {
    if (stopped || !(safeTimeout > 0)) return;
    if (watchdogTimer) clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => {
      stop();
      onTimeout?.();
    }, safeTimeout);
    watchdogTimer.unref?.();
  };

  const markActivity = () => {
    if (stopped) return;
    armWatchdog();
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

  armWatchdog();
  return { markActivity, stop };
}
