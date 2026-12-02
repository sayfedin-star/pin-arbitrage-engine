/**
 * src/core/pinterest/pin-fetchers.mjs
 *
 * Strict Zero-Cookie Scraping, PinResource-Primary Hybrid Fetcher, and Batch Pidgets Ingestion.
 *
 * // [INVARIANT: STRICT-GUEST-SCRAPING] Zero-cookie guest session headers (NO LOGGED-IN COOKIES)
 */

import {
  PINTEREST_PAGE_HEADERS,
  getPinterestXhrHeaders,
  sleep,
  getDefaultDispatcher,
  globalPidgetsCircuitBreaker,
  pinterestFetch,
  parseRetryAfterSeconds
} from './client.mjs';
import {
  PIDGETS_ZERO_COOKIE_HEADERS,
  extractUsernameFromProfileUrl,
  normalizeDomain,
  parseCleanMetric
} from './pin-metrics.mjs';
import { formatPin } from './pin-formatter.mjs';
import { extractPinData } from './pin-html-extractor.mjs';

function attachPinExplicitFlagsAndStructure(formattedPin, rawPin = null) {
  if (!formattedPin || typeof formattedPin !== 'object') return formattedPin;
  formattedPin._has_explicit_saves = Boolean(formattedPin.has_explicit_saves);
  formattedPin._has_explicit_repins = Boolean(formattedPin.has_explicit_repins);

  if (formattedPin.pinner_username === undefined) {
    formattedPin.pinner_username = formattedPin.pinner?.username || formattedPin.creator_username || null;
  }
  if (formattedPin.origin_creator_username === undefined) {
    formattedPin.origin_creator_username = formattedPin.origin_pinner?.username || null;
  }
  if (formattedPin.is_linkless === undefined) {
    formattedPin.is_linkless = Boolean(formattedPin.is_go_linkless || !formattedPin.link);
  }
  if (rawPin && typeof rawPin === 'object') {
    const rawRootId = rawPin.root_pin_id || rawPin.origin_pin?.id || rawPin.originPin?.id || null;
    if (!formattedPin.root_pin_id && rawRootId) {
      formattedPin.root_pin_id = String(rawRootId).trim() || null;
    }
    if (!formattedPin.upload_provenance && rawPin.upload_provenance) {
      formattedPin.upload_provenance = String(rawPin.upload_provenance);
    }
    if (formattedPin.has_ai_disclosure === undefined) {
      formattedPin.has_ai_disclosure = Boolean(
        rawPin.has_ai_disclosure ||
        rawPin.hasAiDisclosure ||
        rawPin.is_ai_generated ||
        rawPin.ai_generated ||
        rawPin.pin_join?.ai_generated ||
        rawPin.pinJoin?.aiGenerated
      );
    }
  } else if (formattedPin.has_ai_disclosure === undefined) {
    formattedPin.has_ai_disclosure = false;
  }

  return formattedPin;
}

function mergeStage1StructuralWithSsrMetrics(stage1Pin, ssrPin) {
  if (!stage1Pin) return ssrPin;
  if (!ssrPin) return stage1Pin;

  const pickSaves = () => {
    const s1 = stage1Pin.saves ?? stage1Pin.save_count;
    const s2 = ssrPin.saves ?? ssrPin.save_count;
    if (s1 !== null && s1 !== undefined && s2 !== null && s2 !== undefined) {
      return Math.max(Number(s1), Number(s2));
    }
    if (s2 !== null && s2 !== undefined) return Number(s2);
    if (s1 !== null && s1 !== undefined) return Number(s1);
    return null;
  };

  const pickRepins = () => {
    const r1 = stage1Pin.repins ?? stage1Pin.repin_count;
    const r2 = ssrPin.repins ?? ssrPin.repin_count;
    if (r1 !== null && r1 !== undefined && r2 !== null && r2 !== undefined) {
      return Math.max(Number(r1), Number(r2));
    }
    if (r2 !== null && r2 !== undefined) return Number(r2);
    if (r1 !== null && r1 !== undefined) return Number(r1);
    return null;
  };

  const mergedSaves = pickSaves();
  const mergedRepins = pickRepins();
  const hasExplicitSaves = Boolean(
    stage1Pin.has_explicit_saves ||
    stage1Pin._has_explicit_saves ||
    ssrPin.has_explicit_saves ||
    ssrPin._has_explicit_saves ||
    mergedSaves !== null
  );
  const hasExplicitRepins = Boolean(
    stage1Pin.has_explicit_repins ||
    stage1Pin._has_explicit_repins ||
    ssrPin.has_explicit_repins ||
    ssrPin._has_explicit_repins ||
    mergedRepins !== null
  );

  const stage1HasLinkedAnns = Boolean(
    stage1Pin.has_linked_annotations ||
    (Array.isArray(stage1Pin.annotations_with_links) && stage1Pin.annotations_with_links.length > 0)
  );
  const useStage1Annotations = Boolean(
    Array.isArray(stage1Pin.annotations) &&
    stage1Pin.annotations.length > 0 &&
    (stage1HasLinkedAnns || !Array.isArray(ssrPin.annotations) || ssrPin.annotations.length === 0)
  );
  const annotations = useStage1Annotations ? stage1Pin.annotations : (ssrPin.annotations || stage1Pin.annotations || []);
  const annotationsWithLinks = useStage1Annotations
    ? (stage1Pin.annotations_with_links || [])
    : (ssrPin.annotations_with_links?.length ? ssrPin.annotations_with_links : (stage1Pin.annotations_with_links || []));

  const genericMethods = new Set(['unhydrated_stub', 'pinterest_platform', 'organic_pin', '']);
  const stage1Method = String(stage1Pin.creation_method || stage1Pin.method || '');
  const ssrMethod = String(ssrPin.creation_method || ssrPin.method || '');
  const creationMethod = !genericMethods.has(stage1Method)
    ? stage1Method
    : (!genericMethods.has(ssrMethod) ? ssrMethod : (stage1Method || ssrMethod || 'pinterest_platform'));

  const isLinkless = Boolean(
    stage1Pin.is_linkless ?? stage1Pin.is_go_linkless ?? ssrPin.is_linkless ?? ssrPin.is_go_linkless ?? false
  );
  const mergedIsRepin = Boolean(stage1Pin.is_repin || ssrPin.is_repin);
  const mergedHasExplicitRepinFlag = Boolean(
    stage1Pin.has_explicit_repin_flag ||
    ssrPin.has_explicit_repin_flag ||
    mergedIsRepin
  );
  const mergedRootPinId = stage1Pin.root_pin_id || ssrPin.root_pin_id || null;
  const mergedRootAgeVerified = mergedIsRepin
    ? Boolean((stage1Pin.root_age_verified === true || ssrPin.root_age_verified === true) && mergedRootPinId)
    : Boolean(stage1Pin.root_age_verified === true || ssrPin.root_age_verified === true);

  const merged = {
    ...stage1Pin,
    ...ssrPin,
    annotations,
    annotations_with_links: annotationsWithLinks,
    has_linked_annotations: Boolean(stage1HasLinkedAnns || ssrPin.has_linked_annotations || annotationsWithLinks.length > 0),
    tags: annotations.map((a) => (typeof a === 'string' ? a : a?.name)).filter(Boolean),
    canonical_pin_id: stage1Pin.canonical_pin_id || ssrPin.canonical_pin_id || null,
    root_pin_id: mergedRootPinId,
    root_age_verified: mergedRootAgeVerified,
    upload_provenance: stage1Pin.upload_provenance || ssrPin.upload_provenance || undefined,
    creation_method: creationMethod,
    method: creationMethod,
    seo_noindex_reason: stage1Pin.seo_noindex_reason ?? ssrPin.seo_noindex_reason ?? null,
    pinner_username: stage1Pin.pinner_username || stage1Pin.pinner?.username || ssrPin.pinner_username || ssrPin.pinner?.username || null,
    origin_creator_username: stage1Pin.origin_creator_username || stage1Pin.origin_pinner?.username || ssrPin.origin_creator_username || ssrPin.origin_pinner?.username || null,
    board_url: stage1Pin.board_url || ssrPin.board_url || null,
    board_order_modified_at: stage1Pin.board_order_modified_at || ssrPin.board_order_modified_at || null,
    is_repin: mergedIsRepin,
    has_explicit_repin_flag: mergedHasExplicitRepinFlag,
    is_linkless: isLinkless,
    is_go_linkless: Boolean(stage1Pin.is_go_linkless || ssrPin.is_go_linkless || isLinkless),
    is_carousel: Boolean(stage1Pin.is_carousel || ssrPin.is_carousel),
    has_ai_disclosure: Boolean(stage1Pin.has_ai_disclosure || ssrPin.has_ai_disclosure),
    created_at: stage1Pin.created_at || ssrPin.created_at || null,
    created_at_pinterest: stage1Pin.created_at_pinterest || ssrPin.created_at_pinterest || null,
    saves: mergedSaves,
    save_count: mergedSaves,
    has_explicit_saves: hasExplicitSaves,
    _has_explicit_saves: hasExplicitSaves,
    repins: mergedRepins,
    repin_count: mergedRepins,
    has_explicit_repins: hasExplicitRepins,
    _has_explicit_repins: hasExplicitRepins,
    comments: Math.max(Number(ssrPin.comments || 0), Number(stage1Pin.comments || 0)),
    comment_count: Math.max(Number(ssrPin.comment_count || ssrPin.comments || 0), Number(stage1Pin.comment_count || stage1Pin.comments || 0)),
    share_count: Math.max(Number(ssrPin.share_count || 0), Number(stage1Pin.share_count || 0)),
    reaction_count: Math.max(Number(ssrPin.reaction_count || 0), Number(stage1Pin.reaction_count || 0))
  };

  return merged;
}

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
        formattedPin = attachPinExplicitFlagsAndStructure(formatPin(pinData), pinData);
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
      if (res.body) await res.body.cancel().catch(() => {});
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
  const interChunkDelayMs = options.sleepMs !== undefined ? Math.max(0, Number(options.sleepMs) || 0) : 50;
  const pidgetsBreaker = options.circuitBreaker !== undefined ? options.circuitBreaker : globalPidgetsCircuitBreaker;

  const validIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds])
      .map(id => String(id || '').trim())
      .filter(id => /^\d{10,30}$/.test(id))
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
      if (String(k).toLowerCase() === 'cookie') continue;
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

      if (idx > 0 && interChunkDelayMs > 0) {
        const jitterMs = interChunkDelayMs + Math.floor(Math.random() * interChunkDelayMs);
        await sleep(jitterMs);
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
          dispatcher
        });

        if (!res.ok) {
          if (res.body) await res.body.cancel().catch(() => {});
          markChunkTransientError(slice, res.status, res.status === 429);
          continue;
        }

        const json = await res.json();
        const rawPins = json?.data?.pins || json?.pins || json?.data || [];
        const pinList = Array.isArray(rawPins) ? rawPins : Object.values(rawPins);
        const returnedIds = new Set();

        for (const pin of pinList) {
          if (!pin || !pin.id) continue;
          const idStr = String(pin.id);
          returnedIds.add(idStr);

          const rawSaves = (
            pin.aggregated_pin_data?.aggregated_stats?.saves ??
            pin.aggregated_stats?.saves ??
            pin.save_count ??
            null
          );
          const hasNonEmptyRawSaves = rawSaves !== null && rawSaves !== undefined && String(rawSaves).trim() !== '';
          const parsedSaves = hasNonEmptyRawSaves ? parseCleanMetric(rawSaves, null, { cap: 50_000_000 }) : null;
          const saves = parsedSaves !== null ? parsedSaves : null;
          const hasExplicitSaves = hasNonEmptyRawSaves && saves !== null;

          const rawRepins = pin.repin_count ?? null;
          const hasNonEmptyRawRepins = rawRepins !== null && rawRepins !== undefined && String(rawRepins).trim() !== '';
          const parsedRepins = hasNonEmptyRawRepins ? parseCleanMetric(rawRepins, null, { cap: 50_000_000 }) : null;
          const repins = parsedRepins !== null ? parsedRepins : null;

          const rawComments = pin.comment_count ?? pin.aggregated_pin_data?.comment_count ?? null;
          const hasNonEmptyRawComments = rawComments !== null && rawComments !== undefined && String(rawComments).trim() !== '';
          const comments = hasNonEmptyRawComments ? parseCleanMetric(rawComments, null, { cap: 10_000_000 }) : null;

          const title = (
            pin.title ||
            pin.story_pin_data?.metadata?.pin_title ||
            pin.rich_metadata?.title ||
            ''
          ).trim();

          const link = pin.link || pin.rich_metadata?.url || '';
          const domain = pin.domain || (link ? normalizeDomain('', link) : '') || '';

          const standardImageUrl =
            pin.images?.['736x']?.url ||
            pin.story_pin_data?.pages?.[0]?.image?.images?.['736x']?.url ||
            pin.images?.['564x']?.url ||
            pin.images?.['236x']?.url ||
            '';

          const hdImageUrl = standardImageUrl
            ? standardImageUrl.replace(/\/(236x|474x|564x|736x)\//, '/1200x/')
            : '';

          const resolvedPinnerUsername = extractUsernameFromProfileUrl(pin.pinner?.profile_url, pin.pinner?.username);
          const pinner = pin.pinner ? {
            id: String(pin.pinner.id || ''),
            username: resolvedPinnerUsername,
            full_name: pin.pinner.full_name || '',
            profile_url: pin.pinner.profile_url || '',
            follower_count: Number(pin.pinner.follower_count || 0),
            pin_count: Number(pin.pinner.pin_count || 0),
            about: pin.pinner.about || '',
            image_small_url: pin.pinner.image_small_url || ''
          } : null;

          const board = pin.board ? {
            id: String(pin.board.id || ''),
            name: pin.board.name || '',
            url: pin.board.url || '',
            pin_count: Number(pin.board.pin_count || 0),
            follower_count: Number(pin.board.follower_count || 0),
            description: pin.board.description || ''
          } : null;

          resultsMap.set(idStr, {
            pin_id: idStr,
            id: idStr,
            saves,
            save_count: saves,
            has_explicit_saves: hasExplicitSaves,
            repins,
            repin_count: repins,
            has_explicit_repins: repins !== null,
            comments,
            comment_count: comments,
            title,
            description: pin.description || '',
            domain,
            destination_url: link,
            link,
            dominant_color: pin.dominant_color || null,
            image_url: standardImageUrl,
            image_hd_url: hdImageUrl,
            images: pin.images || {},
            creator_username: resolvedPinnerUsername,
            pinner,
            creator: pinner,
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

/**
 * PinResource-Primary Hybrid Pin Fetcher (strict ZERO_COOKIE).
 * 1. Lightweight PinResource/get runs PRIMARY (1 request when explicit metrics exist, or on 404/429/403/5xx).
 * 2. SSR HTML (`fetchPinFromPinterest`) runs ONCE strictly as fallback when PinResource/get lacks explicit metrics,
 *    merging Stage 1 structural fields with SSR HTML metrics.
 */
export async function fetchPinHybrid(
  pinId,
  {
    isTelemetryOnly: _isTelemetryOnly = false,
    cookie: _cookie = null,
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
    const merged = mergeStage1StructuralWithSsrMetrics(stage1Pin, ssrRes.pin);
    return {
      ok: true,
      status: 200,
      pin: merged,
      data: merged,
      fastPath: false,
      pinResourceChecked: isNumericSnowflake,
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
      headers: { ...PINTEREST_PAGE_HEADERS },
      zone: 'ZERO_COOKIE',
      redirect: 'follow',
      timeoutMs,
      signal,
      dispatcher,
      ...(hasExplicitBreaker ? { circuitBreaker: opts.circuitBreaker } : {})
    });

    if (!res.ok) {
      if (res.body) await res.body.cancel().catch(() => {});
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
    const parsed = attachPinExplicitFlagsAndStructure(extractPinData(html, cleanId));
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
