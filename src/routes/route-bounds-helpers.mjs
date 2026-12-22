/**
 * src/routes/route-bounds-helpers.mjs
 *
 * Shared pagination bounds (`MAX_PAGE = 1_000`, `MAX_OFFSET = 50_000`, `Infinity`-safe)
 * and client-disconnect `AbortController` lifecycle helpers for route handlers.
 */

const MAX_PAGINATION_PAGE = 1_000;
const MAX_PAGINATION_OFFSET = 50_000;

/**
 * Bounds a raw `page` query parameter into `[1, maxPage]`, guarding against
 * `1e309` (`Infinity`), non-safe integers, `NaN`, negatives, and zero.
 */
export function boundPageParam(raw, { defaultPage = 1, maxPage = MAX_PAGINATION_PAGE } = {}) {
  if (raw === null || raw === undefined) return defaultPage;
  const trimmed = typeof raw === 'number' ? raw : String(raw).trim();
  if (trimmed === '') return defaultPage;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return defaultPage;
  const truncated = Math.trunc(n);
  if (!Number.isSafeInteger(truncated) || truncated < 1) return defaultPage;
  return Math.min(maxPage, truncated);
}

/**
 * Bounds a raw `offset` query parameter into `[0, maxOffset]`, guarding against
 * `1e309` (`Infinity`), non-safe integers, `NaN`, and negatives.
 */
export function boundOffsetParam(raw, { defaultOffset = 0, maxOffset = MAX_PAGINATION_OFFSET } = {}) {
  if (raw === null || raw === undefined) return defaultOffset;
  const trimmed = typeof raw === 'number' ? raw : String(raw).trim();
  if (trimmed === '') return defaultOffset;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return defaultOffset;
  const truncated = Math.trunc(n);
  if (!Number.isSafeInteger(truncated) || truncated < 0) return defaultOffset;
  return Math.min(maxOffset, truncated);
}

/**
 * Wires request/response client disconnect events (`request.raw` `'aborted'`/`'close'`
 * and `reply.raw` premature `'close'`) into an `AbortController` with idempotent cleanup.
 * Never aborts on normal HTTP/1.1 request body completion (`request.raw.complete === true`).
 */
export function createDisconnectAbortController(request, reply) {
  const controller = new AbortController();
  const rawReq = request?.raw || null;
  const rawReply = reply?.raw || null;

  const abortOnDisconnect = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  const onReqAborted = () => abortOnDisconnect();
  const onReqClose = () => {
    if (rawReq && (rawReq.aborted || rawReq.complete !== true)) abortOnDisconnect();
  };
  const onResClose = () => {
    if (rawReply && !rawReply.writableEnded && !rawReply.writableFinished) abortOnDisconnect();
  };

  if (rawReq?.aborted || (rawReply?.destroyed && !rawReply?.writableEnded && !rawReply?.writableFinished)) {
    abortOnDisconnect();
  } else {
    rawReq?.on?.('aborted', onReqAborted);
    rawReq?.on?.('close', onReqClose);
    rawReply?.on?.('close', onResClose);
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    rawReq?.removeListener?.('aborted', onReqAborted);
    rawReq?.removeListener?.('close', onReqClose);
    rawReply?.removeListener?.('close', onResClose);
  };

  return { controller, cleanup };
}
