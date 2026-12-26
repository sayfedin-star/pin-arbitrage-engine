/**
 * src/core/pinterest/pins.mjs
 *
 * Canonical Pinterest Pin Telemetry Extraction, 48-Field Normalization,
 * Strict Guest Scraping, Hybrid PinResource Fallback, and Batch Pidgets Ingestion.
 * Strict linear DAG: pins -> pin-html-extractor -> pin-formatter -> pin-metrics (leaf).
 *
 * // [INVARIANT: STRICT-GUEST-SCRAPING] Zero-cookie guest session headers (NO LOGGED-IN COOKIES)
 */

export { sanitizeDestinationUrl } from '../../domain/wire-sanitizer.mjs';

export {
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta,
  normalizeDomain,
  safeString,
  parseCleanMetric
} from './pin-metrics.mjs';

export {
  extractCanonicalNumericPinId,
  findPinInTree,
  formatPin
} from './pin-formatter.mjs';

import { cancelResponseBody, readBoundedResponseJson, readBoundedResponseText } from '../../lib/bounded-response.mjs';
import {
  getStandardPinterestHeaders,
  getPinterestXhrHeaders,
  getDefaultDispatcher,
  pinterestFetch,
  parseRetryAfterSeconds
} from './client.mjs';
import { formatPin } from './pin-formatter.mjs';
import { extractPinFromHtml } from './pin-html-extractor.mjs';
import {
  attachPinExplicitFlagsAndStructure,
  mergeStage1StructuralWithSsrMetrics
} from './pin-merge-helpers.mjs';
import {
  isValidPinFetchId,
  resolvePinResourceFetchArgs,
  buildPinSuccessEnvelope,
  buildPinFailureEnvelope,
  parsePinResourceBodyOutcome,
  hasExplicitPinMetrics
} from './pin-fetch-helpers.mjs';
export { fetchPinsBatchFromPidgets } from './pin-pidgets.mjs';

/**
 * Fetch single pin via PinResource/get/?data=... endpoint (strict ZERO_COOKIE).
 * Supports both (pinId, options) and (pinId, dispatcher, returnEnvelope) calling conventions.
 *
 * @param {string} pinId
 * @param {object|null} [dispatcherOrOptions]
 * @param {boolean} [returnEnvelope=false]
 * @returns {Promise<object|null>}
 */
export async function fetchPinFromPinResource(pinId, dispatcherOrOptions = null, returnEnvelope = false) {
  const cleanId = String(pinId || '').trim();
  const {
    isOptionsObj,
    timeoutMs,
    signal,
    shouldReturnEnvelope,
    hasExplicitBreaker,
    explicitBreaker
  } = resolvePinResourceFetchArgs(dispatcherOrOptions, returnEnvelope);

  if (!cleanId) {
    return shouldReturnEnvelope ? buildPinFailureEnvelope({ status: 400 }) : null;
  }

  const dataParam = encodeURIComponent(JSON.stringify({
    options: { id: cleanId, field_set_key: 'detailed' },
    context: {}
  }));
  const sourceUrl = encodeURIComponent(`/pin/${cleanId}/`);
  const url = `https://www.pinterest.com/resource/PinResource/get/?source_url=${sourceUrl}&data=${dataParam}`;
  const actualDispatcher = isOptionsObj
    ? (dispatcherOrOptions.dispatcher || getDefaultDispatcher(url))
    : (dispatcherOrOptions || getDefaultDispatcher(url));

  const headers = getPinterestXhrHeaders('', '', {
    sourceUrl: `/pin/${cleanId}/`,
    handler: 'www/pin/[id].js',
    zone: 'ZERO_COOKIE'
  });

  let formattedPin = null;
  let httpStatus = 0;
  let retryAfter = undefined;
  let fetchError = null;
  let confirmedDeleted = false;

  try {
    const res = await pinterestFetch(url, {
      headers,
      zone: 'ZERO_COOKIE',
      timeoutMs,
      signal,
      dispatcher: actualDispatcher,
      ...(hasExplicitBreaker ? { circuitBreaker: explicitBreaker } : {})
    });
    httpStatus = res.status;
    if (res.ok) {
      const outcome = parsePinResourceBodyOutcome(await readBoundedResponseJson(res, 4 * 1024 * 1024), httpStatus, {
        formatPin,
        attachPinExplicitFlagsAndStructure
      });
      formattedPin = outcome.formattedPin;
      httpStatus = outcome.httpStatus;
      confirmedDeleted = outcome.confirmedDeleted;
    } else {
      await cancelResponseBody(res);
      if (res.status === 429) {
        retryAfter = parseRetryAfterSeconds(res.headers?.get?.('retry-after'), 15);
      }
      confirmedDeleted = (res.status === 404 || res.status === 410);
    }
  } catch (err) {
    fetchError = err;
    httpStatus = Number(err?.status) || 0;
  }

  if (shouldReturnEnvelope) {
    if (formattedPin) {
      return buildPinSuccessEnvelope(formattedPin, { fastPath: true, pinResourceChecked: true });
    }
    const isRateLimited = httpStatus === 429 || fetchError?.code === 'CIRCUIT_BREAKER_OPEN';
    const isTransient = Boolean(
      isRateLimited || httpStatus === 403 || httpStatus >= 500 || fetchError || httpStatus === 0
    );
    return {
      ...buildPinFailureEnvelope({
        status: isRateLimited && httpStatus === 0 ? 429 : httpStatus,
        rateLimited: isRateLimited,
        isTransient,
        confirmedDeleted: !isTransient && confirmedDeleted,
        error: fetchError?.message || (httpStatus ? `HTTP ${httpStatus}` : 'pin_resource_empty')
      }),
      retryAfter
    };
  }
  return formattedPin;
}

/**
 * PinResource-Primary Hybrid Pin Fetcher (strict ZERO_COOKIE).
 * 1. Lightweight PinResource/get runs PRIMARY (1 request when explicit metrics exist, or on 404/429/403/5xx).
 * 2. SSR HTML (`fetchPinFromPinterest`) runs ONCE strictly as fallback when PinResource/get lacks explicit metrics,
 *    merging Stage 1 structural fields with SSR HTML metrics.
 */
export async function fetchPinHybrid(
  pinId,
  {
    dispatcher = null,
    timeoutMs = 10000,
    signal = undefined,
    circuitBreaker = undefined
  } = {}
) {
  const cleanId = String(pinId || '').trim();
  if (!isValidPinFetchId(cleanId)) {
    return buildPinFailureEnvelope({ status: 400, error: 'invalid_pin_id' });
  }

  const actualDispatcher = dispatcher || getDefaultDispatcher(`https://www.pinterest.com/pin/${cleanId}/`);
  const breakerOpt = circuitBreaker !== undefined ? { circuitBreaker } : {};
  const isNumericSnowflake = /^\d{10,30}$/.test(cleanId);

  let stage1Pin = null;
  if (isNumericSnowflake) {
    const env = await fetchPinFromPinResource(cleanId, {
      returnEnvelope: true,
      dispatcher: actualDispatcher,
      timeoutMs,
      signal,
      ...breakerOpt
    });

    if (env && (env.status === 404 || env.status === 410 || env.confirmed_deleted)) {
      const deadStatus = env.status === 410 ? 410 : 404;
      return buildPinFailureEnvelope({
        status: deadStatus,
        confirmedDeleted: true,
        error: env.error || `HTTP ${deadStatus}`
      });
    }

    if (env && (env.status === 429 || env.rate_limited || env.status === 403 || env.status >= 500)) {
      const errStatus = env.status || (env.rate_limited ? 429 : 500);
      return buildPinFailureEnvelope({
        status: errStatus,
        rateLimited: errStatus === 429 || env.rate_limited,
        isTransient: true,
        retryAfter: env.retryAfter,
        error: env.error || `HTTP ${errStatus}`
      });
    }

    stage1Pin = env?.pin || env?.data || null;
    if (env?.ok && hasExplicitPinMetrics(stage1Pin)) {
      return buildPinSuccessEnvelope(stage1Pin, { fastPath: true, pinResourceChecked: true });
    }

    if (signal?.aborted) {
      return buildPinFailureEnvelope({ status: 0, isTransient: true, error: 'aborted' });
    }
  }

  // Fallback ONCE to zero-cookie SSR HTML only when PinResource lacked explicit metrics (or non-numeric pinId)
  const ssrRes = await fetchPinFromPinterest(cleanId, {
    dispatcher: actualDispatcher,
    timeoutMs,
    signal,
    ...breakerOpt
  });

  if (ssrRes?.ok && ssrRes.pin) {
    const hadPinResource = Boolean(stage1Pin);
    const merged = mergeStage1StructuralWithSsrMetrics(stage1Pin, ssrRes.pin);
    if (merged && typeof merged === 'object') {
      merged.pin_resource_checked = hadPinResource;
      merged._pin_resource_checked = hadPinResource;
    }
    return buildPinSuccessEnvelope(merged, { fastPath: false, pinResourceChecked: hadPinResource });
  }

  const ssrStatus = Number(ssrRes?.status) || 0;
  const isSsrDead = ssrStatus === 404 || ssrStatus === 410;
  const isSsrRateLimited = Boolean(
    ssrRes?.rate_limited === true ||
    ssrRes?.rateLimited === true ||
    ssrRes?.circuit_open === true ||
    ssrRes?.circuitOpen === true ||
    ssrStatus === 429
  );
  const isSsrTransient = Boolean(
    signal?.aborted ||
    !ssrRes ||
    ssrRes.is_transient_error === true ||
    ssrRes.isTransient === true ||
    isSsrRateLimited ||
    ssrStatus === 403 ||
    ssrStatus === 0 ||
    ssrStatus >= 500 ||
    (!isSsrDead && (Boolean(stage1Pin) || ssrRes.ok !== true))
  );

  if (isSsrTransient) {
    const errStatus = signal?.aborted ? 0 : (ssrStatus || (isSsrRateLimited ? 429 : 0));
    return buildPinFailureEnvelope({
      status: errStatus,
      rateLimited: !signal?.aborted && isSsrRateLimited,
      isTransient: true,
      confirmedDeleted: false,
      retryAfter: ssrRes?.retryAfter,
      error: signal?.aborted ? 'aborted' : (ssrRes?.error || (errStatus ? `HTTP ${errStatus}` : 'ssr_transient_error'))
    });
  }

  if (stage1Pin) {
    return buildPinSuccessEnvelope(stage1Pin, { fastPath: true, pinResourceChecked: true });
  }

  return {
    ...(ssrRes || { ok: false, status: 0, error: 'pin_fetch_failed' }),
    pin: null,
    data: null,
    confirmed_deleted: Boolean(ssrRes?.confirmed_deleted),
    rate_limited: Boolean(ssrRes?.rate_limited || ssrRes?.status === 429)
  };
}

// [INVARIANT: STRICT-GUEST-SCRAPING] Single-request zero-cookie SSR HTML fetcher (zero retry bounce)
export async function fetchPinFromPinterest(pinId, cookieOrOptions = null, maybeOptions = {}) {
  try {
    const cleanId = String(pinId || '').trim();
    if (!isValidPinFetchId(cleanId)) {
      return { ok: false, status: 400, pin: null, data: null, confirmed_deleted: false, error: 'invalid_pin_id' };
    }
    const opts = (typeof cookieOrOptions === 'object' && cookieOrOptions !== null)
      ? cookieOrOptions
      : (maybeOptions || {});
    const url = `https://www.pinterest.com/pin/${cleanId}/`;
    const dispatcher = opts.dispatcher || getDefaultDispatcher(url);
    const timeoutMs = opts.timeoutMs || 10000;
    const signal = opts.signal;
    const hasExplicitBreaker = 'circuitBreaker' in opts;

    const res = await pinterestFetch(url, {
      headers: getStandardPinterestHeaders({
        zone: 'ZERO_COOKIE',
        referer: '',
        extraHeaders: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-User': '?1',
          'upgrade-insecure-requests': '1',
          'Cache-Control': 'no-cache'
        }
      }),
      zone: 'ZERO_COOKIE',
      redirect: 'follow',
      timeoutMs,
      signal,
      dispatcher,
      ...(hasExplicitBreaker ? { circuitBreaker: opts.circuitBreaker } : {})
    });

    if (!res.ok) {
      await cancelResponseBody(res);
      if (res.status === 404 || res.status === 410) {
        return buildPinFailureEnvelope({ status: res.status, confirmedDeleted: true, error: `HTTP ${res.status}` });
      }
      const resRetryAfter = res.status === 429 ? parseRetryAfterSeconds(res.headers?.get?.('retry-after'), 15) : undefined;
      return buildPinFailureEnvelope({
        status: res.status,
        rateLimited: res.status === 429,
        isTransient: res.status === 429 || res.status === 403 || res.status >= 500,
        retryAfter: resRetryAfter,
        error: `HTTP ${res.status}`
      });
    }

    const html = await readBoundedResponseText(res, 5 * 1024 * 1024);
    const parsed = attachPinExplicitFlagsAndStructure(extractPinFromHtml(html, cleanId));
    if (parsed) {
      return { ok: true, status: 200, pin: parsed, data: parsed };
    }

    return { ok: false, status: 200, pin: null, data: null, confirmed_deleted: false, error: 'parse_failed' };
  } catch (err) {
    const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN';
    return buildPinFailureEnvelope({
      status: isBreakerOpen ? 429 : (Number(err?.status) || 0),
      rateLimited: isBreakerOpen,
      isTransient: true,
      error: err.message
    });
  }
}
