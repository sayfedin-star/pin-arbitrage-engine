/**
 * src/core/pinterest/creators-rss.mjs
 *
 * Strict Zero-Cookie Pinterest RSS XML Fetchers & Parsers (`< 160 LOC`).
 * Extracts `<pubDate>` and canonical `<title>` (`rss_title`) via `L0` `pin-title-engine.mjs`.
 */

import {
  getStandardPinterestHeaders,
  getDefaultDispatcher,
  globalPinterestCircuitBreaker,
  pinterestFetch
} from './client.mjs';
import { cleanPinTitleCandidate } from '../../domain/pin-title-engine.mjs';

export function normalizeBoardSlug(boardSlug, fallbackUser = '') {
  let raw = String(boardSlug || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parts = new URL(raw).pathname.split('/').filter(Boolean);
      raw = parts.length >= 2 ? parts[1] : (parts[0] || '');
    } catch (_) {}
  } else if (raw.includes('/')) {
    const parts = raw.split('/').filter(Boolean);
    raw = (parts.length >= 2 && fallbackUser && parts[0].toLowerCase() === fallbackUser.toLowerCase())
      ? parts[1]
      : (parts[parts.length - 1] || '');
  }
  try { raw = decodeURIComponent(raw); } catch (_) {}
  return raw.trim().replace(/^\/+|\/+$/g, '');
}

function unwrapCdata(raw) {
  return String(raw || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/i, '$1').trim();
}

const RSS_PIN_ID_RE = /(?:\/(?:pin|story)\/(?:[^/\s<"']*--)?|[?&]pin_id=)(\d{10,30})(?:[/?"'<#\s&]|$)/i;

function extractPinIdFromRssItem(itemXml) {
  const guidTag = itemXml.match(/<guid\b[^>]*>([\s\S]*?)<\/guid>/i);
  if (guidTag?.[1]) {
    const cleanGuid = unwrapCdata(guidTag[1]);
    const gm = cleanGuid.match(RSS_PIN_ID_RE);
    if (gm?.[1]) return String(gm[1]);
  }
  const linkTag = itemXml.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
  if (linkTag?.[1]) {
    const cleanLink = unwrapCdata(linkTag[1]);
    const lm = cleanLink.match(RSS_PIN_ID_RE);
    if (lm?.[1]) return String(lm[1]);
  }
  return null;
}

export function parseRssItemsXml(rssXml) {
  const pubDatesByPinId = new Map();
  const titlesByPinId = new Map();
  let latestMs = -Infinity;
  let latestPubDate = null;
  if (!rssXml || typeof rssXml !== 'string') return { pubDatesByPinId, titlesByPinId, latestPubDate };

  const itemRegex = /<item\b[^>]*>[\s\S]*?<\/item>/gi;
  let itemMatch;
  while ((itemMatch = itemRegex.exec(rssXml)) !== null) {
    const itemXml = itemMatch[0];
    const pinId = extractPinIdFromRssItem(itemXml);
    if (!pinId) continue;

    const pubDateMatch = itemXml.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i);
    if (pubDateMatch?.[1]) {
      const d = new Date(unwrapCdata(pubDateMatch[1]));
      const ms = d.getTime();
      if (Number.isFinite(ms)) {
        const iso = d.toISOString();
        pubDatesByPinId.set(pinId, iso);
        if (ms > latestMs) { latestMs = ms; latestPubDate = iso; }
      }
    }

    const titleMatch = itemXml.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    if (titleMatch?.[1]) {
      const rawTitle = unwrapCdata(titleMatch[1]).replace(/<[^>]+>/g, ' ').trim();
      const cleanTitle = cleanPinTitleCandidate(rawTitle, { pinId, stripTrailingSitePipe: true, maxLen: 140, decodeEntities: true });
      if (cleanTitle) titlesByPinId.set(pinId, cleanTitle);
    }
  }
  return { pubDatesByPinId, titlesByPinId, latestPubDate };
}

export async function fetchCreatorRssXml(cleanUsername, options = {}) {
  if (options.skipRss === true) return { ok: false, status: 0, skipped: true, xml: null };
  const wwwBreaker = options.wwwCircuitBreaker !== undefined
    ? options.wwwCircuitBreaker
    : (options.circuitBreaker === null ? null : globalPinterestCircuitBreaker);
  if (wwwBreaker && typeof wwwBreaker.isOpen === 'function' && wwwBreaker.isOpen()) {
    return { ok: false, status: 0, skipped: true, xml: null };
  }

  const rssUrl = `https://www.pinterest.com/${encodeURIComponent(cleanUsername)}/feed.rss`;
  const res = await pinterestFetch(rssUrl, {
    zone: 'ZERO_COOKIE',
    headers: getStandardPinterestHeaders({
      zone: 'ZERO_COOKIE',
      referer: '',
      extraHeaders: { Accept: 'application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8' }
    }),
    timeoutMs: options.timeoutMs || 8000,
    signal: options.signal,
    circuitBreaker: wwwBreaker,
    dispatcher: options.dispatcher || getDefaultDispatcher(rssUrl)
  });
  if (!res.ok) {
    if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
    return { ok: false, status: res.status, skipped: false, xml: null };
  }
  return { ok: true, status: res.status, skipped: false, xml: await res.text() };
}

export async function fetchBoardRssPubDates(username, boardSlug, options = {}) {
  const cleanUser = String(username || '').replace(/^@/, '').trim().toLowerCase();
  const cleanSlug = normalizeBoardSlug(boardSlug, cleanUser);
  const emptyMaps = () => ({ pubDatesByPinId: new Map(), titlesByPinId: new Map(), latestPubDate: null });
  if (!cleanUser || !cleanSlug) return { ok: false, error: 'invalid_board_params', ...emptyMaps() };

  const url = `https://www.pinterest.com/${encodeURIComponent(cleanUser)}/${encodeURIComponent(cleanSlug)}.rss`;
  const breakerOpt = options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {};
  try {
    const res = await pinterestFetch(url, {
      zone: 'ZERO_COOKIE',
      headers: getStandardPinterestHeaders({
        zone: 'ZERO_COOKIE',
        referer: '',
        extraHeaders: { Accept: 'application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8' }
      }),
      timeoutMs: options.timeoutMs || 8000,
      signal: options.signal,
      dispatcher: options.dispatcher || getDefaultDispatcher(url),
      ...breakerOpt
    });
    if (!res.ok) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return { ok: false, status: res.status, rate_limited: res.status === 429, error: `HTTP ${res.status}`, ...emptyMaps() };
    }
    const { pubDatesByPinId, titlesByPinId, latestPubDate } = parseRssItemsXml(await res.text());
    return { ok: true, pubDatesByPinId, titlesByPinId, latestPubDate };
  } catch (err) {
    const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN';
    return {
      ok: false,
      status: isBreakerOpen ? 429 : (Number(err?.status) || 0),
      rate_limited: isBreakerOpen,
      error: err.message,
      ...emptyMaps()
    };
  }
}
