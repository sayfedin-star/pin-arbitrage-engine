/**
 * src/lib/ws-frame-parser.mjs
 *
 * Layer-0 zero-dependency stateful RFC 6455 WebSocket frame parser with
 * true mid-chunk TCP backpressure pause/resume, 64 KiB idle buffer shrinking,
 * strict 4 MiB frame/fragment caps (`1009`), and mandatory mask validation (`1002`).
 * Pure built-in Node core (`Buffer` only, zero imports).
 */

const EMPTY_BUF = Buffer.alloc(0);
const MAX_CONTROL_PAYLOAD_BYTES = 125;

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

export const WS_MAX_INBOUND_FRAME_BYTES = 4 * 1024 * 1024; // 4 MiB memory-safety cap
const WS_PARSER_SHRINK_THRESHOLD_BYTES = 64 * 1024; // 64 KiB (65536 B) idle cap

const VALID_OPCODES = new Set([
  WS_OPCODE.CONTINUATION,
  WS_OPCODE.TEXT,
  WS_OPCODE.BINARY,
  WS_OPCODE.CLOSE,
  WS_OPCODE.PING,
  WS_OPCODE.PONG
]);

/**
 * Unmasks or masks `src[srcStart..srcEnd)` into `dst[dstOffset..)` using a 4-byte RFC 6455 key
 * without mutating `src`.
 */
export function xorCopyPayload(src, srcStart, srcEnd, dst, dstOffset, m0, m1, m2, m3) {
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
 * Sticky-buffer offset-cursor RFC 6455 frame parser.
 * - Handles arbitrary split/coalesced TCP segments in O(n) amortized time.
 * - Pauses mid-chunk whenever `onData(payload)` returns `false`, preserving unparsed
 *   remainder bytes without dropping or double-unmasking frames until `resume()` is called.
 * - Shrinks its internal accumulation buffer back to an empty buffer upon completing frames
 *   whenever retained buffer capacity exceeds 64 KiB (`65536` bytes).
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
    this.paused = false;
    this._draining = false;
  }

  _appendChunk(chunk) {
    if (!chunk || chunk.length === 0) return;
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
    const maxSoftCap = Math.max(needed, this.maxFrameBytes + 64);
    let nextCap = Math.max(4096, this.buf.length || 4096);
    while (nextCap < needed && nextCap < maxSoftCap) nextCap *= 2;
    nextCap = Math.min(nextCap, maxSoftCap);
    const grown = Buffer.allocUnsafe(nextCap);
    if (unread > 0) this.buf.copy(grown, 0, this.offset, this.length);
    chunk.copy(grown, unread);
    this.buf = grown;
    this.offset = 0;
    this.length = needed;
  }

  _compactOrShrinkBuffer() {
    if (this.closed) {
      this.buf = EMPTY_BUF;
      this.offset = 0;
      this.length = 0;
      return;
    }
    if (this.offset >= this.length) {
      this.offset = 0;
      this.length = 0;
      if (this.buf.length > WS_PARSER_SHRINK_THRESHOLD_BYTES) {
        this.buf = EMPTY_BUF;
      }
      return;
    }
    if (this.offset > 0 && this.offset >= (this.buf.length >> 1)) {
      const rem = this.length - this.offset;
      this.buf.copy(this.buf, 0, this.offset, this.length);
      this.offset = 0;
      this.length = rem;
    }
  }

  _failProtocol(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.paused = false;
    this.inFragmentedMessage = false;
    this.fragmentedMessageBytes = 0;
    this.buf = EMPTY_BUF;
    this.offset = 0;
    this.length = 0;
    this.onProtocolError?.(code, reason);
  }

  _parseRange(source, startPos, endPos) {
    let pos = startPos;
    while (!this.closed && !this.paused && endPos - pos >= 2) {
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
        if (payload.length > 0 && this.onData) {
          const canContinue = this.onData(payload);
          if (canContinue === false) {
            this.paused = true;
            break;
          }
        }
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
        this.paused = false;
        this.onClose?.(closeCode, closeReason);
        return pos;
      }
    }
    return pos;
  }

  _drainBuffer() {
    if (this._draining || this.closed || this.paused) return;
    this._draining = true;
    try {
      while (!this.closed && !this.paused && this.length - this.offset >= 2) {
        const nextOffset = this._parseRange(this.buf, this.offset, this.length);
        const progressed = nextOffset > this.offset;
        this.offset = nextOffset;
        if (!progressed) break;
      }
      this._compactOrShrinkBuffer();
    } finally {
      this._draining = false;
    }
  }

  /**
   * Feeds an incoming TCP chunk into the parser.
   * Returns `false` if the parser is paused due to downstream backpressure or closed.
   */
  feed(chunk) {
    if (this.closed) return false;
    if (!chunk || chunk.length === 0) return !this.paused;
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

    if (this.paused || this._draining) {
      this._appendChunk(input);
      return false;
    }

    // Fast path: zero-copy parse directly from incoming chunk when sticky buffer is empty
    if (this.length === this.offset) {
      this.offset = 0;
      this.length = 0;
      this._draining = true;
      let consumed = 0;
      try {
        consumed = this._parseRange(input, 0, input.length);
      } finally {
        this._draining = false;
      }
      if (this.closed) {
        this._compactOrShrinkBuffer();
        return false;
      }
      if (consumed < input.length) {
        const rem = input.subarray(consumed);
        if (this.length > this.offset) {
          const queued = Buffer.from(this.buf.subarray(this.offset, this.length));
          this.offset = 0;
          this.length = 0;
          this._appendChunk(rem);
          this._appendChunk(queued);
        } else {
          this._appendChunk(rem);
        }
        if (!this.paused) this._drainBuffer();
      } else {
        this._compactOrShrinkBuffer();
      }
      return !this.paused;
    }

    this._appendChunk(input);
    this._drainBuffer();
    return !this.paused;
  }

  /**
   * Resumes frame parsing after downstream TCP socket drain, continuing strictly
   * from any preserved remainder bytes in FIFO order.
   * Returns `true` if the parser is unpaused and ready for more upstream reads.
   */
  resume() {
    if (this.closed) return false;
    this.paused = false;
    if (this._draining) return true;
    this._drainBuffer();
    return !this.paused && !this.closed;
  }
}
