/**
 * src/core/pinterest/pin-pidgets.mjs
 *
 * Strict Zero-Cookie 50-Pin Pidgets Batch Hydration Client (`widgets.pinterest.com/v3/pidgets/pins/info/`).
 * Delegates pure item parsing to `./pin-pidgets-parser.mjs`.
 */

import { cancelResponseBody, readBoundedResponseJson } from '../../lib/bounded-response.mjs';
import {
  sleep,
  getDefaultDispatcher,
  globalPidgetsCircuitBreaker,
  pinterestFetch
} from './client.mjs';
import { globalPinterestAimdController } from './aimd-controller.mjs';
import { PIDGETS_ZERO_COOKIE_HEADERS } from './pin-metrics.mjs';
import { parsePidgetsPinRecord } from './pin-pidgets-parser.mjs';

/**
 * Batch 50-Pin Pidgets Ingestion Client (strict ZERO_COOKIE).
 * Slices arbitrary pin IDs into chunks of at most 50 IDs and queries widgets.pinterest.com/v3/pidgets/pins/info/
 * Delivers 50 hydrated pins in a single subrequest (<550ms, 98% subrequest reduction).
 *
 * @param {Array<string|number>} pinIds - Array of Pinterest pin snowflake IDs
 * @param {object} [options]
 * @returns {Promise<Map<string, object> & { ok: boolean, failedChunks: number, rateLimited: boolean, pins: Array<object> }>}
 */
export async function fetchPinsBatchFromPidgets(pinIds = [], options = {}) {
  const timeoutMs = options.timeoutMs || 8000;
  const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 5));
  const explicitSleepMs = options.sleepMs !== undefined ? Math.max(0, Number(options.sleepMs) || 0) : null;
  const pidgetsBreaker = options.circuitBreaker !== undefined ? options.circuitBreaker : globalPidgetsCircuitBreaker;
  const aimdController = options.aimdController !== undefined ? options.aimdController : globalPinterestAimdController;
  const sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : sleep;

  const validIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds])
      .map((id) => String(id || '').trim())
      .filter((id) => /^\d{10,30}$/.test(id))
  ));

  const resultsMap = new Map();

  if (validIds.length === 0) {
    resultsMap.ok = true;
    resultsMap.failedChunks = 0;
    resultsMap.rateLimited = false;
    resultsMap.pins = [];
    return resultsMap;
  }

  const sanitizedCustomHeaders = {};
  if (options.headers && typeof options.headers === 'object') {
    for (const [k, v] of Object.entries(options.headers)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const lower = String(k).toLowerCase();
      if (lower === 'cookie' || lower === 'x-csrftoken') continue;
      sanitizedCustomHeaders[k] = v;
    }
  }
  const reqHeaders = {
    ...PIDGETS_ZERO_COOKIE_HEADERS,
    ...sanitizedCustomHeaders
  };

  const chunkSize = 50;
  const chunks = [];
  for (let i = 0; i < validIds.length; i += chunkSize) {
    chunks.push(validIds.slice(i, i + chunkSize));
  }

  let nextChunkIdx = 0;
  let failedChunks = 0;
  let rateLimitedChunks = 0;
  const workerCount = Math.min(concurrency, chunks.length);

  const markChunkTransientError = (slice, status = 0, isRateLimited = false) => {
    failedChunks += 1;
    if (isRateLimited || status === 429) rateLimitedChunks += 1;
    for (const id of slice) {
      if (!resultsMap.has(id)) {
        resultsMap.set(id, {
          pin_id: id,
          id,
          is_missing: false,
          is_transient_error: true,
          rate_limited: Boolean(isRateLimited || status === 429),
          saves: null,
          save_count: null,
          repins: null,
          repin_count: null,
          has_explicit_saves: false,
          has_explicit_repins: false,
          status
        });
      }
    }
  };

  const runChunkWorker = async () => {
    while (nextChunkIdx < chunks.length) {
      const idx = nextChunkIdx++;
      const slice = chunks[idx];
      if (!slice || slice.length === 0) continue;

      if (idx > 0) {
        const currentLimit = aimdController?.getLimit?.('widgets.pinterest.com') ?? 4;
        const baseDelayMs = explicitSleepMs !== null
          ? explicitSleepMs
          : (currentLimit >= 4 ? 25 : 50);
        if (baseDelayMs > 0) {
          const delayMs = explicitSleepMs !== null
            ? baseDelayMs + Math.floor(Math.random() * baseDelayMs)
            : (currentLimit >= 4 ? 25 : baseDelayMs + Math.floor(Math.random() * baseDelayMs));
          await sleepFn(delayMs);
        }
      }

      const endpoint = `https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=${slice.join(',')}`;
      const dispatcher = options.dispatcher || getDefaultDispatcher(endpoint);

      try {
        const res = await pinterestFetch(endpoint, {
          headers: reqHeaders,
          zone: 'ZERO_COOKIE',
          timeoutMs,
          signal: options.signal,
          circuitBreaker: pidgetsBreaker,
          aimdController,
          dispatcher
        });

        if (!res.ok) {
          await cancelResponseBody(res);
          markChunkTransientError(slice, res.status, res.status === 429);
          continue;
        }

        const json = await readBoundedResponseJson(res, 4 * 1024 * 1024);
        const rawPins = json?.data?.pins || json?.pins || json?.data || [];
        const pinList = Array.isArray(rawPins) ? rawPins : Object.values(rawPins);
        const returnedIds = new Set();

        for (const pin of pinList) {
          const parsed = parsePidgetsPinRecord(pin);
          if (!parsed) continue;
          returnedIds.add(parsed.pin_id);
          resultsMap.set(parsed.pin_id, parsed);
        }

        for (const id of slice) {
          if (!returnedIds.has(id) && !resultsMap.has(id)) {
            resultsMap.set(id, {
              pin_id: id,
              id,
              is_missing: true,
              is_transient_error: false,
              saves: null,
              save_count: null,
              repins: null,
              repin_count: null,
              has_explicit_saves: false,
              has_explicit_repins: false
            });
          }
        }
      } catch (err) {
        const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN';
        markChunkTransientError(slice, isBreakerOpen ? 429 : 0, isBreakerOpen);
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runChunkWorker()));

  resultsMap.ok = failedChunks === 0;
  resultsMap.failedChunks = failedChunks;
  resultsMap.rateLimited = rateLimitedChunks > 0;
  resultsMap.pins = Array.from(resultsMap.values());
  return resultsMap;
}
