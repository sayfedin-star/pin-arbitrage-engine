/**
 * src/core/pinterest/creators-pidgets.mjs
 *
 * Strict Zero-Cookie Pidgets & RSS Fetchers for Creator Streams, Board Pins,
 * Board RSS `<pubDate>` Feeds, and Board Section Pins.
 */

import {
  PINTEREST_PAGE_HEADERS,
  getDefaultDispatcher,
  globalPinterestCircuitBreaker,
  globalPidgetsCircuitBreaker,
  pinterestFetch
} from './client.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import {
  PIDGETS_ZERO_COOKIE_HEADERS,
  extractUsernameFromProfileUrl,
  normalizeDomain,
  parseCleanMetric,
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  sanitizeHexColor
} from './pin-metrics.mjs';

function parseIsoTimestamp(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return null;
  if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
    const d = new Date(rawVal);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  const d = new Date(String(rawVal).trim());
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function normalizeBoardSlug(boardSlug, fallbackUser = '') {
  let raw = String(boardSlug || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parts = new URL(raw).pathname.split('/').filter(Boolean);
      raw = parts.length >= 2 ? parts[1] : (parts[0] || '');
    } catch (_) {}
  } else if (raw.includes('/')) {
    const parts = raw.split('/').filter(Boolean);
    if (parts.length >= 2 && fallbackUser && parts[0].toLowerCase() === fallbackUser.toLowerCase()) {
      raw = parts[1];
    } else {
      raw = parts[parts.length - 1] || '';
    }
  }
  try {
    raw = decodeURIComponent(raw);
  } catch (_) {}
  return raw.trim().replace(/^\/+|\/+$/g, '');
}

export function normalizeBoardVase(rawVase, { decodeText = true } = {}) {
  if (!Array.isArray(rawVase)) return [];
  return rawVase.map((v) => {
    if (typeof v === 'string') {
      return { text: (decodeText ? decodeHtmlEntities(v) : v).trim(), link: '' };
    }
    const rawText = String(v?.text || '');
    return {
      text: (decodeText ? decodeHtmlEntities(rawText) : rawText).trim(),
      link: sanitizeHttpUrl(decodeHtmlEntities(String(v?.link || '')), { pinterestBase: true })
    };
  }).filter((v) => v.text.length > 0);
}

function parseRssPubDatesXml(rssXml) {
  const pubDatesByPinId = new Map();
  let latestMs = -Infinity;
  let latestPubDate = null;

  if (!rssXml || typeof rssXml !== 'string') {
    return { pubDatesByPinId, latestPubDate };
  }

  const itemRegex = /<item\b[^>]*>[\s\S]*?<\/item>/gi;
  let itemMatch;
  while ((itemMatch = itemRegex.exec(rssXml)) !== null) {
    const itemXml = itemMatch[0];
    const guidMatch =
      itemXml.match(/<guid\b[^>]*>[\s\S]*?\/pin\/(\d{10,30})\/?[\s\S]*?<\/guid>/i) ||
      itemXml.match(/<link\b[^>]*>[\s\S]*?\/pin\/(\d{10,30})\/?[\s\S]*?<\/link>/i);
    const pubDateMatch = itemXml.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i);
    if (guidMatch && guidMatch[1] && pubDateMatch && pubDateMatch[1]) {
      const cleanedDate = pubDateMatch[1]
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/i, '$1')
        .trim();
      const d = new Date(cleanedDate);
      const ms = d.getTime();
      if (Number.isFinite(ms)) {
        const iso = d.toISOString();
        pubDatesByPinId.set(String(guidMatch[1]), iso);
        if (ms > latestMs) {
          latestMs = ms;
          latestPubDate = iso;
        }
      }
    }
  }

  return { pubDatesByPinId, latestPubDate };
}

function formatPidgetsWidgetPin(p, fallbackUsername = '', pubDatesMap = null, boardCtx = null) {
  if (!p || !p.id) return null;
  const pinId = String(p.id).trim();
  if (!pinId) return null;

  const rawStandardImg = decodeHtmlEntities(
    p.images?.['736x']?.url ||
    p.images?.['564x']?.url ||
    p.images?.['236x']?.url ||
    ''
  );
  const standardImg = sanitizeHttpUrl(rawStandardImg);
  const hdImg = standardImg ? standardImg.replace(/\/(236x|474x|564x|736x)\//, '/1200x/') : '';
  const link = sanitizeDestinationUrl(decodeHtmlEntities(p.link || p.rich_metadata?.url || ''));
  const domain = p.domain || (link ? normalizeDomain('', link) : '') || '';

  const rawSaves = p.aggregated_pin_data?.aggregated_stats?.saves ?? p.aggregated_stats?.saves ?? p.save_count ?? null;
  const saveNum = (rawSaves !== null && rawSaves !== undefined && rawSaves !== '') ? Number(rawSaves) : NaN;
  const saves = Number.isFinite(saveNum) ? Math.max(0, saveNum) : null;
  const hasExplicitSaves = saves !== null;

  const rawRepins = p.repin_count ?? p.repins ?? null;
  const repinNum = (rawRepins !== null && rawRepins !== undefined && rawRepins !== '') ? Number(rawRepins) : NaN;
  const repins = Number.isFinite(repinNum) ? Math.max(0, repinNum) : null;
  const hasExplicitRepins = repins !== null;

  const createdAt = (pubDatesMap && pubDatesMap.get(pinId)) || parseIsoTimestamp(p.created_at || p.created_at_pinterest) || null;
  const resolvedUser = extractUsernameFromProfileUrl(p.pinner?.profile_url, p.pinner?.username) || fallbackUsername || '';
  const title = decodeHtmlEntities(p.title || p.description || '').trim();
  const description = decodeHtmlEntities(p.description || '').trim();
  const boardId = String(p.board?.id || boardCtx?.board_id || '').trim() || null;
  const boardName = decodeHtmlEntities(p.board?.name || boardCtx?.name || '').trim();
  const isVideo = Boolean(
    p.is_video ||
    p.isVideo ||
    p.video_status ||
    p.videos?.video_list ||
    p.videos === true
  );

  return {
    pin_id: pinId,
    title,
    description,
    domain,
    link,
    destination_url: link,
    save_count: saves,
    saves,
    has_explicit_saves: hasExplicitSaves,
    repin_count: repins,
    repins,
    has_explicit_repins: hasExplicitRepins,
    image_url: standardImg,
    image_hd_url: hdImg,
    dominant_color: sanitizeHexColor(p.dominant_color || p.dominantColor, '#888888'),
    created_at: createdAt,
    created_at_pinterest: createdAt,
    creator_username: resolvedUser || null,
    pinner_username: resolvedUser || null,
    board_id: boardId,
    board_name: boardName,
    is_video: isVideo
  };
}

/**
 * Creator Visual Stream + Best-Effort RSS pubDate Fusion (strict ZERO_COOKIE, isolated 'pidgets' vs 'www' breakers).
 */
export async function fetchCreatorLatestPinsPidgets(username, options = {}) {
  const cleanUsername = String(username || '').replace(/^@/, '').trim().toLowerCase();
  if (!cleanUsername) {
    return { ok: false, error: 'invalid_username', status: 400, rss_status: 0, breaker_host: 'pidgets', pins: [], count: 0 };
  }

  const timeoutMs = options.timeoutMs || 8000;
  const pidgetsUrl = `https://widgets.pinterest.com/v3/pidgets/users/${encodeURIComponent(cleanUsername)}/pins/`;
  const rssUrl = `https://www.pinterest.com/${encodeURIComponent(cleanUsername)}/feed.rss`;
  const pidgetsDispatcher = options.dispatcher || getDefaultDispatcher(pidgetsUrl);
  const rssDispatcher = options.dispatcher || getDefaultDispatcher(rssUrl);
  const pidgetsBreaker = options.circuitBreaker !== undefined ? options.circuitBreaker : globalPidgetsCircuitBreaker;
  const wwwBreaker = options.wwwCircuitBreaker !== undefined
    ? options.wwwCircuitBreaker
    : (options.circuitBreaker === null ? null : globalPinterestCircuitBreaker);

  const pidgetsPromise = pinterestFetch(pidgetsUrl, {
    zone: 'ZERO_COOKIE',
    headers: { ...PINTEREST_PAGE_HEADERS },
    timeoutMs,
    signal: options.signal,
    circuitBreaker: pidgetsBreaker,
    dispatcher: pidgetsDispatcher
  }).then(async (r) => {
    if (!r.ok) {
      if (r.body && !r.bodyUsed) await r.body.cancel().catch(() => {});
      return { ok: false, status: r.status };
    }
    return { ok: true, status: r.status, data: await r.json() };
  });

  const wwwBreakerOpen = Boolean(wwwBreaker && typeof wwwBreaker.isOpen === 'function' && wwwBreaker.isOpen());
  const rssPromise = wwwBreakerOpen
    ? Promise.resolve({ ok: false, status: 0, skipped: true })
    : pinterestFetch(rssUrl, {
        zone: 'ZERO_COOKIE',
        headers: { ...PINTEREST_PAGE_HEADERS },
        timeoutMs,
        signal: options.signal,
        circuitBreaker: wwwBreaker,
        dispatcher: rssDispatcher
      }).then(async (r) => {
        if (!r.ok) {
          if (r.body && !r.bodyUsed) await r.body.cancel().catch(() => {});
          return { ok: false, status: r.status };
        }
        return { ok: true, status: r.status, xml: await r.text() };
      });

  const [pidgetsResult, rssResult] = await Promise.allSettled([pidgetsPromise, rssPromise]);

  const pidgetsOk = pidgetsResult.status === 'fulfilled' && pidgetsResult.value.ok === true;
  const pidgetsStatus = pidgetsResult.status === 'fulfilled'
    ? Number(pidgetsResult.value?.status || 0)
    : (pidgetsResult.reason?.code === 'CIRCUIT_BREAKER_OPEN' ? 429 : Number(pidgetsResult.reason?.status || 0));
  const rssOk = rssResult.status === 'fulfilled' && rssResult.value.ok === true;
  const rssStatus = rssResult.status === 'fulfilled'
    ? Number(rssResult.value?.status || 0)
    : (rssResult.reason?.code === 'CIRCUIT_BREAKER_OPEN' ? 429 : Number(rssResult.reason?.status || 0));

  if (!pidgetsOk) {
    const errMsg = pidgetsResult.status === 'rejected'
      ? (pidgetsResult.reason?.message || 'pidgets_failed')
      : `HTTP ${pidgetsStatus || 0}`;
    return {
      ok: false,
      error: errMsg,
      status: pidgetsStatus || 0,
      rss_status: rssStatus || 0,
      breaker_host: 'pidgets',
      user: null,
      pins: [],
      count: 0
    };
  }

  const pidgetsData = pidgetsResult.value.data;
  const rssXml = rssOk ? rssResult.value.xml : null;
  const { pubDatesByPinId: pubDatesMap } = parseRssPubDatesXml(rssXml);

  const rawUser = pidgetsData?.data?.user || {};
  const rawPins = pidgetsData?.data?.pins || [];

  const user = {
    username: cleanUsername,
    full_name: decodeHtmlEntities(rawUser.full_name || cleanUsername),
    about: decodeHtmlEntities(rawUser.about || ''),
    profile_url: sanitizeHttpUrl(decodeHtmlEntities(rawUser.profile_url || ''), { pinterestBase: true }) || `https://www.pinterest.com/${encodeURIComponent(cleanUsername)}/`,
    image_small_url: sanitizeHttpUrl(decodeHtmlEntities(rawUser.image_small_url || '')) || null,
    pin_count: parseCleanMetric(rawUser.pin_count ?? 0, 0, { preserveCeiling: true, cap: 0 }),
    follower_count: parseCleanMetric(rawUser.follower_count ?? 0, 0, { preserveCeiling: true, cap: 0 })
  };

  const pins = [];
  for (const p of rawPins) {
    const formatted = formatPidgetsWidgetPin(p, cleanUsername, pubDatesMap);
    if (formatted) pins.push(formatted);
  }

  return {
    ok: true,
    status: pidgetsStatus || 200,
    rss_status: rssStatus || 0,
    breaker_host: 'pidgets',
    user,
    pins,
    count: pins.length
  };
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

  const timeoutMs = options.timeoutMs || 8000;
  const url = `https://widgets.pinterest.com/v3/pidgets/boards/${encodeURIComponent(cleanUser)}/${encodeURIComponent(cleanSlug)}/pins/`;
  const dispatcher = options.dispatcher || getDefaultDispatcher(url);

  try {
    const res = await pinterestFetch(url, {
      zone: 'ZERO_COOKIE',
      headers: { ...PIDGETS_ZERO_COOKIE_HEADERS },
      timeoutMs,
      signal: options.signal,
      circuitBreaker: options.circuitBreaker !== undefined ? options.circuitBreaker : globalPidgetsCircuitBreaker,
      dispatcher
    });

    if (!res.ok) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return {
        ok: false,
        status: res.status,
        rate_limited: res.status === 429,
        error: `HTTP ${res.status}`,
        pins: [],
        board: null,
        total: 0
      };
    }

    const json = await res.json();
    const rawBoard = json?.data?.board || null;
    const board = rawBoard ? {
      board_id: rawBoard.id ? String(rawBoard.id) : null,
      name: decodeHtmlEntities(rawBoard.name || ''),
      description: decodeHtmlEntities(rawBoard.description || ''),
      url: sanitizeHttpUrl(decodeHtmlEntities(rawBoard.url || ''), { pinterestBase: true }),
      pin_count: parseCleanMetric(rawBoard.pin_count ?? 0, 0, { preserveCeiling: true, cap: 0 }),
      follower_count: parseCleanMetric(rawBoard.follower_count ?? 0, 0, { preserveCeiling: true, cap: 0 }),
      image_thumbnail_url: sanitizeHttpUrl(decodeHtmlEntities(rawBoard.image_thumbnail_url || '')) || null
    } : null;

    const rawPins = Array.isArray(json?.data?.pins) ? json.data.pins : [];
    const pins = [];
    for (const p of rawPins) {
      const formatted = formatPidgetsWidgetPin(p, cleanUser, null, board);
      if (formatted) pins.push(formatted);
    }

    return { ok: true, pins, board, total: pins.length };
  } catch (err) {
    const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN';
    return {
      ok: false,
      status: isBreakerOpen ? 429 : (Number(err?.status) || 0),
      rate_limited: isBreakerOpen,
      error: err.message,
      pins: [],
      board: null,
      total: 0
    };
  }
}

/**
 * Zero-cookie Board RSS `<pubDate>` Extractor (`https://www.pinterest.com/{user}/{slug}.rss`).
 */
export async function fetchBoardRssPubDates(username, boardSlug, options = {}) {
  const cleanUser = String(username || '').replace(/^@/, '').trim().toLowerCase();
  const cleanSlug = normalizeBoardSlug(boardSlug, cleanUser);
  if (!cleanUser || !cleanSlug) {
    return { ok: false, error: 'invalid_board_params', pubDatesByPinId: new Map(), latestPubDate: null };
  }

  const timeoutMs = options.timeoutMs || 8000;
  const url = `https://www.pinterest.com/${encodeURIComponent(cleanUser)}/${encodeURIComponent(cleanSlug)}.rss`;
  const dispatcher = options.dispatcher || getDefaultDispatcher(url);
  const breakerOpt = options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {};

  try {
    const res = await pinterestFetch(url, {
      zone: 'ZERO_COOKIE',
      headers: { ...PINTEREST_PAGE_HEADERS },
      timeoutMs,
      signal: options.signal,
      dispatcher,
      ...breakerOpt
    });

    if (!res.ok) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return {
        ok: false,
        status: res.status,
        rate_limited: res.status === 429,
        error: `HTTP ${res.status}`,
        pubDatesByPinId: new Map(),
        latestPubDate: null
      };
    }

    const xml = await res.text();
    const { pubDatesByPinId, latestPubDate } = parseRssPubDatesXml(xml);
    return { ok: true, pubDatesByPinId, latestPubDate };
  } catch (err) {
    const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN';
    return {
      ok: false,
      status: isBreakerOpen ? 429 : (Number(err?.status) || 0),
      rate_limited: isBreakerOpen,
      error: err.message,
      pubDatesByPinId: new Map(),
      latestPubDate: null
    };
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

  const timeoutMs = options.timeoutMs || 8000;
  const url = `https://widgets.pinterest.com/v3/pidgets/sections/${encodeURIComponent(cleanSectionId)}/pins/`;
  const dispatcher = options.dispatcher || getDefaultDispatcher(url);

  try {
    const res = await pinterestFetch(url, {
      zone: 'ZERO_COOKIE',
      headers: { ...PIDGETS_ZERO_COOKIE_HEADERS },
      timeoutMs,
      signal: options.signal,
      circuitBreaker: options.circuitBreaker !== undefined ? options.circuitBreaker : globalPidgetsCircuitBreaker,
      dispatcher
    });

    if (!res.ok) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return {
        ok: false,
        status: res.status,
        rate_limited: res.status === 429,
        error: `HTTP ${res.status}`,
        pins: [],
        total: 0
      };
    }

    const json = await res.json();
    const rawPins = Array.isArray(json?.data?.pins)
      ? json.data.pins
      : (Array.isArray(json?.pins) ? json.pins : []);
    const pins = [];
    for (const p of rawPins) {
      const formatted = formatPidgetsWidgetPin(p, '');
      if (formatted) pins.push(formatted);
    }

    return { ok: true, pins, total: pins.length };
  } catch (err) {
    const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN';
    return {
      ok: false,
      status: isBreakerOpen ? 429 : (Number(err?.status) || 0),
      rate_limited: isBreakerOpen,
      error: err.message,
      pins: [],
      total: 0
    };
  }
}
