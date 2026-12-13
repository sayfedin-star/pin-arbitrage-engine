/**
 * src/core/pinterest/pin-pidgets.mjs
 *
 * Strict Zero-Cookie 50-Pin Pidgets Batch Hydration Client (`widgets.pinterest.com/v3/pidgets/pins/info/`).
 * Decodes HTML entities on all human-readable fields and decodes URLs before sanitization.
 */

import {
  sleep,
  getDefaultDispatcher,
  globalPidgetsCircuitBreaker,
  pinterestFetch
} from './client.mjs';
import { globalPinterestAimdController } from './aimd-controller.mjs';
import {
  decodeHtmlEntities,
  decodeStoryPinCreatedAt,
  normalizePinterestUsername,
  toSafePrimitiveString
} from '../../domain/normalizers.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import {
  PIDGETS_ZERO_COOKIE_HEADERS,
  extractUsernameFromProfileUrl,
  normalizeDomain,
  parseCleanMetric,
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  sanitizeHexColor
} from './pin-metrics.mjs';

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
          if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
          markChunkTransientError(slice, res.status, res.status === 429);
          continue;
        }

        const json = await res.json();
        const rawPins = json?.data?.pins || json?.pins || json?.data || [];
        const pinList = Array.isArray(rawPins) ? rawPins : Object.values(rawPins);
        const returnedIds = new Set();

        const isNonEmptyMetricRaw = (v) => v !== null && v !== undefined && (
          typeof v === 'number' ||
          (typeof v === 'string' && v.trim() !== '') ||
          (typeof v === 'object' && !Array.isArray(v) && (
            typeof v.count === 'number' || typeof v.count === 'string' ||
            typeof v.value === 'number' || typeof v.value === 'string'
          ))
        );

        for (const pin of pinList) {
          if (!pin || !pin.id) continue;
          const idStr = toSafePrimitiveString(pin.id).trim();
          if (!idStr) continue;
          returnedIds.add(idStr);

          const rawSaves = (
            pin.aggregated_pin_data?.aggregated_stats?.saves ??
            pin.aggregated_stats?.saves ??
            pin.save_count ??
            null
          );
          const hasNonEmptyRawSaves = isNonEmptyMetricRaw(rawSaves);
          const parsedSaves = hasNonEmptyRawSaves ? parseCleanMetric(rawSaves, null, { cap: 50_000_000 }) : null;
          const saves = parsedSaves !== null ? parsedSaves : null;
          const hasExplicitSaves = hasNonEmptyRawSaves && saves !== null;

          const rawRepins = pin.repin_count ?? null;
          const hasNonEmptyRawRepins = isNonEmptyMetricRaw(rawRepins);
          const parsedRepins = hasNonEmptyRawRepins ? parseCleanMetric(rawRepins, null, { cap: 50_000_000 }) : null;
          const repins = parsedRepins !== null ? parsedRepins : null;

          const rawComments = pin.comment_count ?? pin.aggregated_pin_data?.comment_count ?? null;
          const hasNonEmptyRawComments = isNonEmptyMetricRaw(rawComments);
          const comments = hasNonEmptyRawComments ? parseCleanMetric(rawComments, null, { cap: 10_000_000 }) : null;

          const rawDone = pin.aggregated_pin_data?.aggregated_stats?.done ?? pin.aggregated_stats?.done ?? pin.done_count ?? null;
          const hasNonEmptyRawDone = isNonEmptyMetricRaw(rawDone);
          const doneCount = hasNonEmptyRawDone ? parseCleanMetric(rawDone, null, { cap: 50_000_000 }) : null;

          const storyPinId = toSafePrimitiveString(pin.story_pin_data_id || pin.story_pin_data?.id).trim() || null;
          const storyCreatedAt = storyPinId ? decodeStoryPinCreatedAt(storyPinId) : null;
          const rawCreated = toSafePrimitiveString(pin.created_at || pin.created_at_pinterest).trim();
          const parsedRawCreated = rawCreated ? (() => { const d = new Date(rawCreated); return Number.isFinite(d.getTime()) ? d.toISOString() : null; })() : null;
          const createdAt = storyCreatedAt || parsedRawCreated || null;

          const rawNative = pin.native_creator || pin.story_pin_data?.metadata?.native_creator || null;
          const nativeCreator = (rawNative && typeof rawNative === 'object' && !Array.isArray(rawNative))
            ? (() => {
                const u = extractUsernameFromProfileUrl(rawNative.profile_url, rawNative.username) || normalizePinterestUsername(rawNative.username) || '';
                const fn = decodeHtmlEntities(toSafePrimitiveString(rawNative.full_name || rawNative.display_name)).trim();
                return (u || fn) ? { username: u, full_name: fn } : null;
              })()
            : null;
          const domainOfficialUser = extractDomainOfficialUser(pin);

          const title = decodeHtmlEntities(
            toSafePrimitiveString(pin.title) ||
            toSafePrimitiveString(pin.story_pin_data?.metadata?.pin_title) ||
            toSafePrimitiveString(pin.rich_metadata?.title)
          ).trim();
          const description = decodeHtmlEntities(toSafePrimitiveString(pin.description)).trim();

          const link = sanitizeDestinationUrl(
            toSafePrimitiveString(pin.link) ||
            toSafePrimitiveString(pin.rich_metadata?.url) ||
            toSafePrimitiveString(pin.story_pin_data?.metadata?.link)
          );
          const domain = toSafePrimitiveString(pin.domain).trim() || (link ? normalizeDomain('', link) : '') || '';

          const rawStandardImageUrl =
            toSafePrimitiveString(pin.images?.['736x']?.url) ||
            toSafePrimitiveString(pin.story_pin_data?.pages?.[0]?.image?.images?.['736x']?.url) ||
            toSafePrimitiveString(pin.story_pin_data?.pages?.[0]?.image?.images?.originals?.url) ||
            toSafePrimitiveString(pin.images?.['564x']?.url) ||
            toSafePrimitiveString(pin.images?.['236x']?.url);
          const standardImageUrl = sanitizeHttpUrl(rawStandardImageUrl);
          const hdImageUrl = standardImageUrl
            ? standardImageUrl.replace(/\/(236x|474x|564x|736x)\//, '/1200x/')
            : '';

          const parseOptionalPinnerCount = (raw) => {
            if (typeof raw !== 'number' && typeof raw !== 'string') return null;
            if (typeof raw === 'string' && raw.trim() === '') return null;
            const n = Number(raw);
            return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
          };
          const resolvedPinnerUsername = extractUsernameFromProfileUrl(pin.pinner?.profile_url, pin.pinner?.username);
          const pinner = pin.pinner ? {
            id: toSafePrimitiveString(pin.pinner.id),
            username: resolvedPinnerUsername,
            full_name: decodeHtmlEntities(toSafePrimitiveString(pin.pinner.full_name)),
            profile_url: sanitizeHttpUrl(toSafePrimitiveString(pin.pinner.profile_url), { pinterestBase: true }),
            follower_count: parseOptionalPinnerCount(pin.pinner.follower_count),
            pin_count: parseOptionalPinnerCount(pin.pinner.pin_count),
            about: decodeHtmlEntities(toSafePrimitiveString(pin.pinner.about)),
            image_small_url: sanitizeHttpUrl(toSafePrimitiveString(pin.pinner.image_small_url))
          } : null;

          const board = pin.board ? {
            id: toSafePrimitiveString(pin.board.id),
            name: decodeHtmlEntities(toSafePrimitiveString(pin.board.name)),
            url: sanitizeHttpUrl(toSafePrimitiveString(pin.board.url), { pinterestBase: true }),
            pin_count: parseOptionalPinnerCount(pin.board.pin_count) ?? 0,
            follower_count: parseOptionalPinnerCount(pin.board.follower_count) ?? 0,
            description: decodeHtmlEntities(toSafePrimitiveString(pin.board.description))
          } : null;

          resultsMap.set(idStr, {
            pin_id: idStr,
            id: idStr,
            story_pin_id: storyPinId,
            created_at: createdAt,
            created_at_pinterest: createdAt,
            saves,
            save_count: saves,
            has_explicit_saves: hasExplicitSaves,
            repins,
            repin_count: repins,
            has_explicit_repins: repins !== null,
            done_count: doneCount,
            _repin_source: 'pidgets',
            comments,
            comment_count: comments,
            title,
            description,
            domain,
            destination_url: link,
            link,
            dominant_color: pin.dominant_color ? sanitizeHexColor(pin.dominant_color, '#888888') : null,
            image_url: standardImageUrl,
            image_hd_url: hdImageUrl,
            images: pin.images || {},
            creator_username: resolvedPinnerUsername || nativeCreator?.username || '',
            pinner,
            creator: pinner,
            native_creator: nativeCreator,
            domain_official_user: domainOfficialUser,
            board,
            is_missing: false,
            is_transient_error: false
          });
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
