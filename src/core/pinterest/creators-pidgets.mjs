/**
 * src/core/pinterest/creators-pidgets.mjs
 *
 * Strict Zero-Cookie Pidgets Fetchers for Creator Streams, Board Pins,
 * and Board Section Pins (`< 350 LOC`), fused with RSS `<pubDate>` + `<title>`
 * from `./creators-rss.mjs` and authentic titles from `L0` `pin-title-engine.mjs`.
 */

import { PINTEREST_ORIGINS } from '../../lib/pinterest-hosts.mjs';
import { cancelResponseBody, readBoundedResponseJson } from '../../lib/bounded-response.mjs';
import {
  getDefaultDispatcher,
  globalPidgetsCircuitBreaker,
  pinterestFetch
} from './client.mjs';
import {
  extractRetryAfterHeader,
  isPinterestRateLimitedHeader,
  parseRetryAfterSeconds
} from './client-transport.mjs';
import {
  decodeHtmlEntities,
  decodeStoryPinCreatedAt,
  normalizePinterestUsername,
  toSafePrimitiveString
} from '../../domain/normalizers.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { extractAuthenticPinTitle } from '../../domain/pin-title-engine.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import {
  PIDGETS_ZERO_COOKIE_HEADERS,
  extractUsernameFromProfileUrl,
  normalizeDomain,
  parseCleanMetric,
  sanitizeHexColor
} from './pin-metrics.mjs';
import { parseOptionalPidgetsMetric } from './pin-pidgets-parser.mjs';
import {
  buildPidgetsBoardPinsUrl,
  buildPidgetsSectionPinsUrl,
  buildPidgetsUserPinsUrl
} from './urls.mjs';
import {
  normalizeBoardSlug,
  parseRssItemsXml,
  fetchCreatorRssXml,
  fetchBoardRssPubDates
} from './creators-rss.mjs';

export { fetchBoardRssPubDates };

function parseIsoTimestamp(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return null;
  const d = new Date(typeof rawVal === 'number' && Number.isFinite(rawVal) ? rawVal : String(rawVal).trim());
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

export function normalizeBoardVase(rawVase, { decodeText = true } = {}) {
  if (!Array.isArray(rawVase)) return [];
  return rawVase.map((v) => {
    if (typeof v === 'string') return { text: (decodeText ? decodeHtmlEntities(v) : v).trim(), link: '' };
    const rawText = String(v?.text || '');
    return {
      text: (decodeText ? decodeHtmlEntities(rawText) : rawText).trim(),
      link: sanitizeHttpUrl(String(v?.link || ''), { pinterestBase: true })
    };
  }).filter((v) => v.text.length > 0);
}

function normalizeNativeCreator(rawPin) {
  const nc = rawPin?.native_creator || rawPin?.story_pin_data?.metadata?.native_creator || null;
  if (!nc || typeof nc !== 'object' || Array.isArray(nc)) return null;
  const username = extractUsernameFromProfileUrl(nc.profile_url, nc.username) || normalizePinterestUsername(nc.username) || '';
  const fullName = decodeHtmlEntities(toSafePrimitiveString(nc.full_name || nc.display_name)).trim();
  if (!username && !fullName) return null;
  return { username, full_name: fullName };
}

function extractStoryCoverImageUrl(p) {
  const firstPage = Array.isArray(p?.story_pin_data?.pages) ? p.story_pin_data.pages[0] : null;
  const firstBlock = Array.isArray(firstPage?.blocks) ? firstPage.blocks[0] : null;
  return (
    toSafePrimitiveString(p?.images?.['736x']?.url) ||
    toSafePrimitiveString(firstPage?.image?.images?.['736x']?.url) ||
    toSafePrimitiveString(firstPage?.image?.images?.originals?.url) ||
    toSafePrimitiveString(firstBlock?.image?.images?.['736x']?.url) ||
    toSafePrimitiveString(firstBlock?.image?.images?.originals?.url) ||
    toSafePrimitiveString(p?.images?.['564x']?.url) ||
    toSafePrimitiveString(firstPage?.image?.images?.['564x']?.url) ||
    toSafePrimitiveString(p?.images?.['237x']?.url) ||
    toSafePrimitiveString(p?.images?.['236x']?.url) ||
    toSafePrimitiveString(firstPage?.image?.images?.['236x']?.url) ||
    ''
  );
}

function formatPidgetsWidgetPin(p, fallbackUsername = '', rssData = null, boardCtx = null) {
  if (!p || !p.id) return null;
  const pinId = String(p.id).trim();
  if (!pinId) return null;

  const pubDatesMap = rssData instanceof Map ? rssData : (rssData?.pubDatesByPinId || null);
  const titlesMap = rssData instanceof Map ? null : (rssData?.titlesByPinId || null);

  const storyPinId = toSafePrimitiveString(p.story_pin_data_id || p.story_pin_data?.id).trim() || null;
  const standardImg = sanitizeHttpUrl(extractStoryCoverImageUrl(p));
  const hdImg = standardImg ? standardImg.replace(/\/(236x|237x|474x|564x|736x)\//, '/1200x/') : '';
  const rawLink = toSafePrimitiveString(p.link || p.rich_metadata?.url || p.story_pin_data?.metadata?.link || '');
  const link = sanitizeDestinationUrl(rawLink);
  const domain = toSafePrimitiveString(p.domain).trim() || (link ? normalizeDomain('', link) : '') || '';

  const rawSaves = p.aggregated_pin_data?.aggregated_stats?.saves ?? p.aggregated_stats?.saves ?? p.save_count ?? null;
  const saves = parseOptionalPidgetsMetric(rawSaves);
  const repins = parseOptionalPidgetsMetric(p.repin_count ?? p.repins ?? null);
  const doneCount = parseOptionalPidgetsMetric(p.aggregated_pin_data?.aggregated_stats?.done ?? p.aggregated_stats?.done ?? p.done_count ?? null);
  const commentCount = parseOptionalPidgetsMetric(p.comment_count ?? p.aggregated_pin_data?.comment_count ?? null);

  const rssPubDate = (pubDatesMap && pubDatesMap.get(pinId)) || null;
  const storyCreatedAt = storyPinId ? decodeStoryPinCreatedAt(storyPinId) : null;
  const createdAt = rssPubDate || storyCreatedAt || parseIsoTimestamp(p.created_at || p.created_at_pinterest) || null;
  const rssTitle = (titlesMap && titlesMap.get(pinId)) || '';
  const nativeCreator = normalizeNativeCreator(p);
  const domainOfficialUser = extractDomainOfficialUser(p);
  const resolvedUser = extractUsernameFromProfileUrl(p.pinner?.profile_url, p.pinner?.username) || nativeCreator?.username || fallbackUsername || '';
  const description = decodeHtmlEntities(toSafePrimitiveString(p.description)).trim();
  const storyTitle = toSafePrimitiveString(p.story_pin_data?.metadata?.pin_title || p.story_pin_data?.title || '');
  const titleInfo = extractAuthenticPinTitle(
    { ...p, title: p.title || storyTitle, pin_id: pinId, rss_title: rssTitle, destination_url: link, link },
    { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true }
  );

  return {
    pin_id: pinId,
    story_pin_id: storyPinId,
    title: titleInfo.title || '',
    title_tier: titleInfo.title_tier,
    rss_title: rssTitle || null,
    auto_alt_text: titleInfo.auto_alt_text || null,
    description,
    domain,
    link,
    destination_url: link,
    save_count: saves,
    saves,
    has_explicit_saves: saves !== null,
    repin_count: repins,
    repins,
    has_explicit_repins: repins !== null,
    done_count: doneCount,
    comment_count: commentCount,
    image_url: standardImg,
    image_hd_url: hdImg,
    dominant_color: sanitizeHexColor(p.dominant_color || p.dominantColor, '#888888'),
    created_at: createdAt,
    created_at_pinterest: createdAt,
    creator_username: resolvedUser || null,
    pinner_username: resolvedUser || null,
    native_creator: nativeCreator,
    domain_official_user: domainOfficialUser,
    board_id: String(p.board?.id || boardCtx?.board_id || '').trim() || null,
    board_name: decodeHtmlEntities(p.board?.name || boardCtx?.name || '').trim(),
    is_video: Boolean(p.is_video || p.isVideo || p.video_status || p.videos?.video_list || p.videos === true)
  };
}

function resolveBreakerRetryAfterSec(breaker) {
  const remMs = Number(breaker?.getRemainingCooldownMs?.() ?? 0);
  return remMs > 0 ? Math.max(1, Math.ceil(remMs / 1000)) : null;
}

function resolvePidgets429RetryAfter(res, breaker) {
  return parseRetryAfterSeconds(extractRetryAfterHeader(res), null) ?? resolveBreakerRetryAfterSec(breaker);
}

function buildPidgetsErr(err, extra = {}, breaker = null) {
  const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN' || err?.name === 'CircuitBreakerOpenError';
  const isRateLimitedBreaker = isBreakerOpen && err?.isRateLimited !== false;
  const retryAfter = isRateLimitedBreaker
    ? (parseRetryAfterSeconds(err?.retryAfterSeconds ?? err?.remainingSeconds ?? err?.retryAfter ?? err?.retry_after, null) ?? resolveBreakerRetryAfterSec(breaker))
    : null;
  return {
    ok: false,
    status: isBreakerOpen ? (isRateLimitedBreaker ? 429 : (Number(err?.status) || 503)) : (Number(err?.status) || 0),
    rate_limited: isRateLimitedBreaker,
    ...(retryAfter !== null ? { retryAfter } : {}),
    error: err.message,
    pins: [],
    total: 0,
    ...extra
  };
}

/**
 * Creator Visual Stream + Zero-Extra-Call RSS `<pubDate>` & `<title>` Fusion.
 */
export async function fetchCreatorLatestPinsPidgets(username, options = {}) {
  const cleanUsername = String(username || '').replace(/^@/, '').trim().toLowerCase();
  if (!cleanUsername) {
    return { ok: false, error: 'invalid_username', status: 400, rss_status: 0, breaker_host: 'pidgets', pins: [], count: 0 };
  }

  const timeoutMs = options.timeoutMs || 8000;
  const pidgetsUrl = buildPidgetsUserPinsUrl(cleanUsername);
  const pidgetsBreaker = options.circuitBreaker !== undefined ? options.circuitBreaker : globalPidgetsCircuitBreaker;

  const pidgetsPromise = pinterestFetch(pidgetsUrl, {
    zone: 'ZERO_COOKIE',
    headers: { ...PIDGETS_ZERO_COOKIE_HEADERS },
    timeoutMs,
    signal: options.signal,
    circuitBreaker: pidgetsBreaker,
    dispatcher: options.dispatcher || getDefaultDispatcher(pidgetsUrl)
  }).then(async (r) => {
    const isRlHdr = isPinterestRateLimitedHeader(r);
    if (!r.ok || isRlHdr) {
      await cancelResponseBody(r);
      const effStatus = isRlHdr ? 429 : r.status;
      const retryAfter = effStatus === 429 ? resolvePidgets429RetryAfter(r, pidgetsBreaker) : null;
      return { ok: false, status: effStatus, ...(retryAfter !== null ? { retryAfter } : {}) };
    }
    return { ok: true, status: r.status, data: await readBoundedResponseJson(r, 4 * 1024 * 1024) };
  });

  const [pidgetsResult, rssResult] = await Promise.allSettled([
    pidgetsPromise,
    fetchCreatorRssXml(cleanUsername, { ...options, timeoutMs })
  ]);

  const pidgetsOk = pidgetsResult.status === 'fulfilled' && pidgetsResult.value.ok === true;
  const isPidgetsBreakerReject = pidgetsResult.status === 'rejected' &&
    (pidgetsResult.reason?.code === 'CIRCUIT_BREAKER_OPEN' || pidgetsResult.reason?.name === 'CircuitBreakerOpenError');
  const isPidgetsRateLimitBreakerReject = isPidgetsBreakerReject && pidgetsResult.reason?.isRateLimited !== false;
  const pidgetsStatus = pidgetsResult.status === 'fulfilled'
    ? Number(pidgetsResult.value?.status || 0)
    : (isPidgetsBreakerReject
      ? (isPidgetsRateLimitBreakerReject ? 429 : (Number(pidgetsResult.reason?.status) || 503))
      : Number(pidgetsResult.reason?.status || 0));
  const rssOk = rssResult.status === 'fulfilled' && rssResult.value.ok === true;
  const rssStatus = rssResult.status === 'fulfilled'
    ? Number(rssResult.value?.status || 0)
    : (rssResult.reason?.code === 'CIRCUIT_BREAKER_OPEN' ? (rssResult.reason?.isRateLimited === false ? (Number(rssResult.reason?.status) || 503) : 429) : Number(rssResult.reason?.status || 0));

  if (!pidgetsOk) {
    const errMsg = pidgetsResult.status === 'rejected'
      ? (pidgetsResult.reason?.message || 'pidgets_failed')
      : `HTTP ${pidgetsStatus || 0}`;
    const isRateLimited = pidgetsStatus === 429 || isPidgetsRateLimitBreakerReject;
    const retryAfter = pidgetsResult.status === 'fulfilled'
      ? (pidgetsResult.value?.retryAfter ?? (isRateLimited ? resolveBreakerRetryAfterSec(pidgetsBreaker) : null))
      : (isRateLimited
        ? (parseRetryAfterSeconds(
          pidgetsResult.reason?.retryAfterSeconds ?? pidgetsResult.reason?.remainingSeconds ?? pidgetsResult.reason?.retryAfter ?? pidgetsResult.reason?.retry_after,
          null
        ) ?? resolveBreakerRetryAfterSec(pidgetsBreaker))
        : null);
    return {
      ok: false, error: errMsg, status: pidgetsStatus || 0, rate_limited: isRateLimited,
      ...(retryAfter !== null ? { retryAfter } : {}),
      rss_status: rssStatus || 0,
      breaker_host: 'pidgets', user: null, pins: [], count: 0
    };
  }

  const pidgetsData = pidgetsResult.value.data;
  const rssParsed = parseRssItemsXml(rssOk ? rssResult.value.xml : null);
  const rawUser = pidgetsData?.data?.user || {};
  const user = {
    username: cleanUsername,
    full_name: decodeHtmlEntities(rawUser.full_name || cleanUsername),
    about: decodeHtmlEntities(rawUser.about || ''),
    profile_url: sanitizeHttpUrl(rawUser.profile_url || '', { pinterestBase: true }) || `${PINTEREST_ORIGINS.WWW}/${encodeURIComponent(cleanUsername)}/`,
    image_small_url: sanitizeHttpUrl(rawUser.image_small_url || '') || null,
    pin_count: parseCleanMetric(rawUser.pin_count ?? 0, 0, { preserveCeiling: true, cap: 0 }),
    follower_count: parseCleanMetric(rawUser.follower_count ?? 0, 0, { preserveCeiling: true, cap: 0 })
  };

  const pins = collectUniqueFormattedPidgetsPins(pidgetsData?.data?.pins, cleanUsername, rssParsed);
  return { ok: true, status: pidgetsStatus || 200, rss_status: rssStatus || 0, breaker_host: 'pidgets', user, pins, count: pins.length };
}

function collectUniqueFormattedPidgetsPins(rawPins, username, rssData = null, board = null) {
  const pins = [];
  const seenIds = new Set();
  for (const p of (Array.isArray(rawPins) ? rawPins : [])) {
    const formatted = formatPidgetsWidgetPin(p, username, rssData, board);
    if (!formatted) continue;
    const pid = String(formatted.id || formatted.pin_id || '').trim();
    if (pid) {
      if (seenIds.has(pid)) continue;
      seenIds.add(pid);
    }
    pins.push(formatted);
  }
  return pins;
}

/**
 * Zero-cookie Board Pidgets Stream (`widgets.pinterest.com/v3/pidgets/boards/{user}/{slug}/pins/`).
 */
export async function fetchBoardPinsPidgets(username, boardSlug, options = {}) {
  const cleanUser = String(username || '').replace(/^@/, '').trim().toLowerCase();
  const cleanSlug = normalizeBoardSlug(boardSlug, cleanUser);
  if (!cleanUser || !cleanSlug) {
    return { ok: false, error: 'invalid_board_params', pins: [], board: null, total: 0 };
  }

  const url = buildPidgetsBoardPinsUrl(cleanUser, cleanSlug);
  const pidgetsBreaker = options.circuitBreaker !== undefined ? options.circuitBreaker : globalPidgetsCircuitBreaker;
  try {
    const res = await pinterestFetch(url, {
      zone: 'ZERO_COOKIE',
      headers: { ...PIDGETS_ZERO_COOKIE_HEADERS },
      timeoutMs: options.timeoutMs || 8000,
      signal: options.signal,
      circuitBreaker: pidgetsBreaker,
      dispatcher: options.dispatcher || getDefaultDispatcher(url)
    });
    const isRlHdr = isPinterestRateLimitedHeader(res);
    if (!res.ok || isRlHdr) {
      await cancelResponseBody(res);
      const effStatus = isRlHdr ? 429 : res.status;
      const retryAfter = effStatus === 429 ? resolvePidgets429RetryAfter(res, pidgetsBreaker) : null;
      return {
        ok: false, status: effStatus, rate_limited: effStatus === 429,
        ...(retryAfter !== null ? { retryAfter } : {}),
        error: `HTTP ${effStatus}`, pins: [], board: null, total: 0
      };
    }

    const json = await readBoundedResponseJson(res, 4 * 1024 * 1024);
    const rawBoard = json?.data?.board || null;
    const board = rawBoard ? {
      board_id: rawBoard.id ? String(rawBoard.id) : null,
      name: decodeHtmlEntities(rawBoard.name || ''),
      description: decodeHtmlEntities(rawBoard.description || ''),
      url: sanitizeHttpUrl(rawBoard.url || '', { pinterestBase: true }),
      pin_count: parseCleanMetric(rawBoard.pin_count ?? 0, 0, { preserveCeiling: true, cap: 0 }),
      follower_count: parseCleanMetric(rawBoard.follower_count ?? 0, 0, { preserveCeiling: true, cap: 0 }),
      image_thumbnail_url: sanitizeHttpUrl(rawBoard.image_thumbnail_url || '') || null
    } : null;

    const rssData = options.rssData || (
      (options.pubDatesByPinId || options.titlesByPinId)
        ? { pubDatesByPinId: options.pubDatesByPinId || null, titlesByPinId: options.titlesByPinId || null }
        : null
    );
    const pins = collectUniqueFormattedPidgetsPins(json?.data?.pins, cleanUser, rssData, board);
    return { ok: true, pins, board, total: pins.length };
  } catch (err) {
    return buildPidgetsErr(err, { board: null }, pidgetsBreaker);
  }
}

/**
 * Zero-cookie Board Section Pidgets Stream (`widgets.pinterest.com/v3/pidgets/sections/{sectionId}/pins/`).
 */
export async function fetchSectionPinsPidgets(sectionId, options = {}) {
  const cleanSectionId = String(sectionId || '').trim();
  if (!cleanSectionId || !/^[a-zA-Z0-9_-]{3,64}$/.test(cleanSectionId)) {
    return { ok: false, error: 'invalid_section_id', pins: [], total: 0 };
  }

  const url = buildPidgetsSectionPinsUrl(cleanSectionId);
  const pidgetsBreaker = options.circuitBreaker !== undefined ? options.circuitBreaker : globalPidgetsCircuitBreaker;
  try {
    const res = await pinterestFetch(url, {
      zone: 'ZERO_COOKIE',
      headers: { ...PIDGETS_ZERO_COOKIE_HEADERS },
      timeoutMs: options.timeoutMs || 8000,
      signal: options.signal,
      circuitBreaker: pidgetsBreaker,
      dispatcher: options.dispatcher || getDefaultDispatcher(url)
    });
    const isRlHdr = isPinterestRateLimitedHeader(res);
    if (!res.ok || isRlHdr) {
      await cancelResponseBody(res);
      const effStatus = isRlHdr ? 429 : res.status;
      const retryAfter = effStatus === 429 ? resolvePidgets429RetryAfter(res, pidgetsBreaker) : null;
      return {
        ok: false, status: effStatus, rate_limited: effStatus === 429,
        ...(retryAfter !== null ? { retryAfter } : {}),
        error: `HTTP ${effStatus}`, pins: [], total: 0
      };
    }

    const json = await readBoundedResponseJson(res, 4 * 1024 * 1024);
    const rawPins = Array.isArray(json?.data?.pins) ? json.data.pins : (Array.isArray(json?.pins) ? json.pins : []);
    const pins = collectUniqueFormattedPidgetsPins(rawPins, '');
    return { ok: true, pins, total: pins.length };
  } catch (err) {
    return buildPidgetsErr(err, {}, pidgetsBreaker);
  }
}
