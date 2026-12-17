/**
 * src/core/pinterest/pins.mjs
 *
 * Canonical Pinterest Pin Telemetry Extraction, 48-Field Normalization,
 * Strict Guest Scraping, Hybrid PinResource Fallback, and Batch Pidgets Ingestion.
 * Strict linear DAG: pins -> pin-html-extractor -> pin-formatter -> pin-metrics (leaf).
 *
 * // [INVARIANT: STRICT-GUEST-SCRAPING] Zero-cookie guest session headers (NO LOGGED-IN COOKIES)
 */

export {
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta,
  sanitizeStoredCeilingDelta,
  sanitizeDestinationUrl,
  normalizeDomain,
  safeString,
  parseCleanMetric
} from './pin-metrics.mjs';

export {
  extractCanonicalNumericPinId,
  findPinInTree,
  formatPin
} from './pin-formatter.mjs';

export {
  extractPinFromHtml
} from './pin-html-extractor.mjs';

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
  const isOptionsObj = Boolean(
    dispatcherOrOptions &&
    typeof dispatcherOrOptions === 'object' &&
    typeof dispatcherOrOptions.dispatch !== 'function' &&
    (
      'dispatcher' in dispatcherOrOptions ||
      'timeoutMs' in dispatcherOrOptions ||
      'signal' in dispatcherOrOptions ||
      'returnEnvelope' in dispatcherOrOptions ||
      'circuitBreaker' in dispatcherOrOptions ||
      Object.keys(dispatcherOrOptions).length === 0
    )
  );
  const timeoutMs = (isOptionsObj && dispatcherOrOptions.timeoutMs) ? dispatcherOrOptions.timeoutMs : 10000;
  const signal = isOptionsObj ? dispatcherOrOptions.signal : undefined;
  const shouldReturnEnvelope = Boolean(returnEnvelope || (isOptionsObj && dispatcherOrOptions.returnEnvelope));
  const hasExplicitBreaker = Boolean(isOptionsObj && 'circuitBreaker' in dispatcherOrOptions);
  const explicitBreaker = hasExplicitBreaker ? dispatcherOrOptions.circuitBreaker : undefined;

  if (!cleanId) {
    return shouldReturnEnvelope
      ? { ok: false, status: 400, pin: null, data: null, rate_limited: false, is_transient_error: false, confirmed_deleted: false }
      : null;
  }

  const dataParam = encodeURIComponent(JSON.stringify({
    options: {
      id: cleanId,
      field_set_key: 'detailed'
    },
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
      const body = await res.json();
      const pinData = body?.resource_response?.data;
      if (pinData) {
        const taggedPinData = (pinData && typeof pinData === 'object') ? { ...pinData, _source: pinData._source || 'PinResource' } : pinData;
        formattedPin = attachPinExplicitFlagsAndStructure(formatPin(taggedPinData), pinData);
        if (formattedPin && typeof formattedPin === 'object') {
          formattedPin._source = formattedPin._source || 'PinResource';
          formattedPin.pin_resource_checked = true;
          formattedPin._pin_resource_checked = true;
        }
      } else {
        const apiHttpStatus = Number(body?.resource_response?.http_status || 0);
        if (apiHttpStatus === 404 || apiHttpStatus === 410) {
          httpStatus = apiHttpStatus;
          confirmedDeleted = true;
        } else if (apiHttpStatus === 429 || apiHttpStatus >= 500) {
          httpStatus = apiHttpStatus;
        } else if (body?.resource_response?.status === 'failure') {
          httpStatus = apiHttpStatus || 404;
          confirmedDeleted = (httpStatus === 404 || httpStatus === 410);
        }
      }
    } else {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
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
      return {
        ok: true,
        status: 200,
        pin: formattedPin,
        data: formattedPin,
        fastPath: true,
        pinResourceChecked: true,
        rate_limited: false,
        is_transient_error: false,
        confirmed_deleted: false
      };
    }
    const isRateLimited = httpStatus === 429 || fetchError?.code === 'CIRCUIT_BREAKER_OPEN';
    const isTransient = Boolean(
      isRateLimited ||
      httpStatus === 403 ||
      httpStatus >= 500 ||
      fetchError ||
      httpStatus === 0
    );
    return {
      ok: false,
      status: isRateLimited && httpStatus === 0 ? 429 : httpStatus,
      pin: null,
      data: null,
      retryAfter,
      rate_limited: isRateLimited,
      is_transient_error: isTransient,
      confirmed_deleted: Boolean(!isTransient && confirmedDeleted),
      error: fetchError?.message || (httpStatus ? `HTTP ${httpStatus}` : 'pin_resource_empty')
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
  if (!cleanId || cleanId.startsWith('-') || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{9,127}$/.test(cleanId)) {
    return {
      ok: false,
      status: 400,
      pin: null,
      data: null,
      confirmed_deleted: false,
      rate_limited: false,
      is_transient_error: false,
      error: 'invalid_pin_id'
    };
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
      return {
        ok: false,
        status: deadStatus,
        pin: null,
        data: null,
        confirmed_deleted: true,
        rate_limited: false,
        is_transient_error: false,
        error: env.error || `HTTP ${deadStatus}`
      };
    }

    if (env && (env.status === 429 || env.rate_limited || env.status === 403 || env.status >= 500)) {
      const errStatus = env.status || (env.rate_limited ? 429 : 500);
      return {
        ok: false,
        status: errStatus,
        pin: null,
        data: null,
        rate_limited: Boolean(errStatus === 429 || env.rate_limited),
        is_transient_error: true,
        confirmed_deleted: false,
        ...(env.retryAfter !== undefined ? { retryAfter: env.retryAfter } : {}),
        error: env.error || `HTTP ${errStatus}`
      };
    }

    stage1Pin = env?.pin || env?.data || null;
    if (
      env?.ok &&
      stage1Pin &&
      (stage1Pin.has_explicit_saves || stage1Pin._has_explicit_saves || stage1Pin.has_explicit_repins || stage1Pin._has_explicit_repins)
    ) {
      return {
        ok: true,
        status: 200,
        pin: stage1Pin,
        data: stage1Pin,
        fastPath: true,
        pinResourceChecked: true,
        rate_limited: false,
        is_transient_error: false,
        confirmed_deleted: false
      };
    }

    if (signal?.aborted) {
      return {
        ok: false,
        status: 0,
        pin: null,
        data: null,
        rate_limited: false,
        is_transient_error: true,
        confirmed_deleted: false,
        error: 'aborted'
      };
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
    return {
      ok: true,
      status: 200,
      pin: merged,
      data: merged,
      fastPath: false,
      pinResourceChecked: hadPinResource,
      rate_limited: false,
      is_transient_error: false,
      confirmed_deleted: false
    };
  }

  if (stage1Pin) {
    return {
      ok: true,
      status: 200,
      pin: stage1Pin,
      data: stage1Pin,
      fastPath: true,
      pinResourceChecked: true,
      rate_limited: false,
      is_transient_error: false,
      confirmed_deleted: false
    };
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
    if (!cleanId || cleanId.startsWith('-') || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{9,127}$/.test(cleanId)) {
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
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      if (res.status === 404 || res.status === 410) {
        return {
          ok: false,
          status: res.status,
          pin: null,
          data: null,
          confirmed_deleted: true,
          rate_limited: false,
          is_transient_error: false,
          error: `HTTP ${res.status}`
        };
      }
      const resRetryAfter = res.status === 429 ? parseRetryAfterSeconds(res.headers?.get?.('retry-after'), 15) : undefined;
      return {
        ok: false,
        status: res.status,
        pin: null,
        data: null,
        confirmed_deleted: false,
        rate_limited: res.status === 429,
        is_transient_error: res.status === 429 || res.status === 403 || res.status >= 500,
        ...(resRetryAfter !== undefined ? { retryAfter: resRetryAfter } : {}),
        error: `HTTP ${res.status}`
      };
    }

    const html = await res.text();
    const parsed = attachPinExplicitFlagsAndStructure(extractPinFromHtml(html, cleanId));
    if (parsed) {
      return { ok: true, status: 200, pin: parsed, data: parsed };
    }

    return { ok: false, status: 200, pin: null, data: null, confirmed_deleted: false, error: 'parse_failed' };
  } catch (err) {
    const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN';
    return {
      ok: false,
      status: isBreakerOpen ? 429 : (Number(err?.status) || 0),
      pin: null,
      data: null,
      rate_limited: isBreakerOpen,
      is_transient_error: true,
      confirmed_deleted: false,
      error: err.message
    };
  }
}
