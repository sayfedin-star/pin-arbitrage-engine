/**
 * src/lib/bounded-response.mjs
 *
 * Pure L0 leaf (zero internal imports, `<= 150 NL`):
 * Hard-capped HTTP response body readers (`readBoundedResponseText`, `readBoundedResponseJson`)
 * and safe Undici body stream cancellation (`cancelResponseBody`).
 */

const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function createResponseTooLargeError(maxBytes, receivedBytes = null) {
  const detail = receivedBytes !== null ? ` (${receivedBytes} > ${maxBytes} bytes)` : ` (> ${maxBytes} bytes)`;
  const err = new Error(`HTTP response body exceeded max limit${detail}`);
  err.code = 'RESPONSE_TOO_LARGE';
  err.maxBytes = maxBytes;
  if (receivedBytes !== null) err.receivedBytes = receivedBytes;
  return err;
}

function resolveMaxBytes(maxBytes) {
  const n = Number(maxBytes);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : DEFAULT_MAX_RESPONSE_BYTES;
}

/**
 * Cancels an unconsumed Fetch/Undici response body stream cleanly so sockets
 * return to the pool immediately instead of leaking file descriptors.
 */
export async function cancelResponseBody(res) {
  try {
    if (res?.body && !res.bodyUsed && typeof res.body.cancel === 'function') {
      await res.body.cancel();
    }
  } catch (_) {}
}

async function assertDeclaredContentLengthWithinCap(res, limit) {
  const rawLen = typeof res?.headers?.get === 'function' ? res.headers.get('content-length') : null;
  if (rawLen === null || rawLen === '') return;
  const declared = Number(rawLen);
  if (Number.isFinite(declared) && declared > limit) {
    await cancelResponseBody(res);
    throw createResponseTooLargeError(limit, declared);
  }
}

/**
 * Streams a Fetch/Undici `Response` (or lightweight test mock) into a UTF-8 string
 * while enforcing a strict `maxBytes` cap. Cancels `res.body` immediately on overshoot
 * or stream error and throws an Error with `err.code = 'RESPONSE_TOO_LARGE'`.
 */
export async function readBoundedResponseText(res, maxBytes = DEFAULT_MAX_RESPONSE_BYTES) {
  if (!res) return '';
  const limit = resolveMaxBytes(maxBytes);
  await assertDeclaredContentLengthWithinCap(res, limit);

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf = value instanceof Uint8Array
          ? value
          : (typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value));
        totalBytes += buf.byteLength;
        if (totalBytes > limit) {
          await reader.cancel().catch(() => {});
          throw createResponseTooLargeError(limit, totalBytes);
        }
        chunks.push(buf);
      }
    } catch (err) {
      if (err?.code !== 'RESPONSE_TOO_LARGE') {
        await reader.cancel().catch(() => {});
      }
      throw err;
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    return new TextDecoder('utf-8').decode(Buffer.concat(chunks, totalBytes));
  }

  if (typeof res.text === 'function') {
    const text = await res.text();
    const byteLen = Buffer.byteLength(String(text ?? ''), 'utf8');
    if (byteLen > limit) throw createResponseTooLargeError(limit, byteLen);
    return String(text ?? '');
  }

  if (typeof res.arrayBuffer === 'function') {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > limit) throw createResponseTooLargeError(limit, buf.byteLength);
    return new TextDecoder('utf-8').decode(buf);
  }

  return '';
}

function parseJsonAllowingSingleBom(text) {
  const normalized = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return JSON.parse(normalized);
}

/**
 * Reads and parses a JSON Fetch/Undici `Response` (or lightweight test mock) while
 * enforcing a strict `maxBytes` cap. Cancels `res.body` on overshoot/error.
 */
export async function readBoundedResponseJson(res, maxBytes = DEFAULT_MAX_RESPONSE_BYTES) {
  if (!res) throw new Error('Missing HTTP response object');
  const limit = resolveMaxBytes(maxBytes);
  await assertDeclaredContentLengthWithinCap(res, limit);

  if (res.body && typeof res.body.getReader === 'function') {
    const text = await readBoundedResponseText(res, limit);
    return parseJsonAllowingSingleBom(text);
  }

  if (typeof res.json === 'function') {
    const data = await res.json();
    if (data !== undefined) {
      const serialized = JSON.stringify(data);
      const byteLen = Buffer.byteLength(serialized, 'utf8');
      if (byteLen > limit) throw createResponseTooLargeError(limit, byteLen);
    }
    return data;
  }

  const text = await readBoundedResponseText(res, limit);
  return parseJsonAllowingSingleBom(text);
}
