/**
 * src/modules/keywords/trends-popular-pins.mjs
 *
 * Clean-Slate Zero-Cookie Pinterest Trends Popular Pins Collage Service (`< 180 LOC`).
 * Strictly backed by `POST https://trends.pinterest.com/term_images/` (`fetchTrendsTermImages`),
 * upgraded to `/736x/`, capped at 9 strictly sanitized `i.pinimg.com` HTTP(S) images.
 * Every entry emits `pin_id: ''`, `source: 'trends_collage'`, and a Pinterest search link.
 */

import { pinterestFetch } from '../../core/pinterest/index.mjs';
import { fetchTrendsTermImages } from '../../core/pinterest/trends-client.mjs';
import { isTransientPgConnectionError } from '../../db/retry.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { markWireDecoded, sanitizeHttpUrl, sanitizePopularPinsWire } from '../../domain/wire-sanitizer.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { setTrendsCacheEntry, isPgProgrammingError } from './trends-cache.mjs';
import { normalizeTrendCountry } from './trends-interest.mjs';

const MAX_COLLAGE_IMAGES = 9;
const PINIMG_SIZE_RE = /\/(?:236|237|474|564)x\//;
const POPULAR_PIN_KEY_RE = /^(?:pin_id|id|title|image_url|image|link|url|source)$/i;

function isRethrowablePgError(err) {
  return isPgProgrammingError(err) || isTransientPgConnectionError(err);
}

function sanitizePinimg736xUrl(rawUrl) {
  const safe = sanitizeHttpUrl(toSafePrimitiveString(rawUrl), { allowRelative: false });
  if (!safe) return '';
  try {
    const parsed = new URL(safe);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname.toLowerCase() !== 'i.pinimg.com') {
      return '';
    }
    return safe.replace(PINIMG_SIZE_RE, '/736x/');
  } catch (_) {
    return '';
  }
}

function buildSearchLinkForTerm(term, { decodeText = true } = {}) {
  const raw = toSafePrimitiveString(term);
  const clean = (decodeText ? decodeHtmlEntities(raw) : raw).trim();
  return clean ? `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(clean)}` : '';
}

function buildCollageEntries(collageImages = [], term = '', maxCount = MAX_COLLAGE_IMAGES, { decodeText = true } = {}) {
  const cap = Math.max(1, Math.min(MAX_COLLAGE_IMAGES, Number(maxCount) || MAX_COLLAGE_IMAGES));
  const rawTerm = toSafePrimitiveString(term);
  const decodedTerm = (decodeText ? decodeHtmlEntities(rawTerm) : rawTerm).trim();
  const searchLink = buildSearchLinkForTerm(decodedTerm, { decodeText: false });
  const seen = new Set();
  const entries = [];
  for (const rawImg of (Array.isArray(collageImages) ? collageImages : [])) {
    const img = sanitizePinimg736xUrl(rawImg);
    if (!img || seen.has(img)) continue;
    seen.add(img);
    entries.push(markWireDecoded({
      pin_id: '',
      title: decodedTerm ? `${decodedTerm} Trend Pin` : 'Pinterest Trend Pin',
      image_url: img,
      link: searchLink,
      domain: '',
      saves: 0,
      save_count: 0,
      source: 'trends_collage'
    }));
    if (entries.length >= cap) break;
  }
  return markWireDecoded(entries);
}

export function backfillCollageImagesFromPopularPins(collageImages = [], popularPins = [], maxCount = MAX_COLLAGE_IMAGES) {
  const cap = Math.max(1, Math.min(MAX_COLLAGE_IMAGES, Number(maxCount) || MAX_COLLAGE_IMAGES));
  const seen = new Set();
  const out = [];
  const pushImg = (raw) => {
    const img = sanitizePinimg736xUrl(raw);
    if (!img || seen.has(img)) return;
    seen.add(img);
    out.push(img);
  };
  for (const raw of (Array.isArray(collageImages) ? collageImages : [])) {
    pushImg(raw);
    if (out.length >= cap) return out;
  }
  if (out.length > 0) return out;
  for (const pin of (Array.isArray(popularPins) ? popularPins : [])) {
    pushImg(typeof pin === 'string' ? pin : (pin?.image_url ?? pin?.image ?? ''));
    if (out.length >= cap) break;
  }
  return out;
}

export function sanitizePopularPinsList(pins, { decodeText = true, term = '' } = {}) {
  if (!Array.isArray(pins)) return [];
  const cleanedRaw = sanitizePopularPinsWire(pins, { keepEmptyUrlStrings: true, decodeText });
  const rawTerm = toSafePrimitiveString(term);
  const decodedTerm = (decodeText ? decodeHtmlEntities(rawTerm) : rawTerm).trim();
  const seen = new Set();
  const out = [];
  for (const pin of cleanedRaw) {
    if (!pin || typeof pin !== 'object' || Array.isArray(pin)) continue;
    if (!Object.keys(pin).some((k) => POPULAR_PIN_KEY_RE.test(k))) continue;
    const img = sanitizePinimg736xUrl(pin.image_url ?? pin.image ?? '');
    if (!img || seen.has(img)) continue;
    seen.add(img);
    const rawTitle = toSafePrimitiveString(pin.title ?? '').trim();
    const title = rawTitle || (decodedTerm ? `${decodedTerm} Trend Pin` : 'Pinterest Trend Pin');
    const linkTerm = decodedTerm || title;
    const entry = {
      pin_id: '',
      title,
      image_url: img,
      link: buildSearchLinkForTerm(linkTerm, { decodeText: false }),
      domain: '',
      saves: 0,
      save_count: 0,
      source: 'trends_collage'
    };
    out.push(decodeText ? markWireDecoded(entry) : entry);
    if (out.length >= MAX_COLLAGE_IMAGES) break;
  }
  return decodeText ? markWireDecoded(out) : out;
}

export function buildEffectivePopularPins(popularPins = [], collageImages = [], term = '', { decodeText = true } = {}) {
  const images = backfillCollageImagesFromPopularPins(collageImages, popularPins, MAX_COLLAGE_IMAGES);
  return buildCollageEntries(images, term, MAX_COLLAGE_IMAGES, { decodeText });
}

function finalizePopularPinsPayload({ term, collageImages, extra = {} }) {
  const cleanImages = backfillCollageImagesFromPopularPins(collageImages, [], MAX_COLLAGE_IMAGES);
  const entries = buildCollageEntries(cleanImages, term, MAX_COLLAGE_IMAGES);
  return {
    success: true,
    term,
    source: 'trends_collage',
    popular_pins: entries,
    effective_popular_pins: entries,
    collage_images: cleanImages,
    ...extra
  };
}

export async function fetchPinterestTrendsPopularPins(sql, term, country = 'US', force = false, options = {}) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm) return { success: false, error: 'Term is required' };
  const safeCountry = normalizeTrendCountry(country, { defaultCountry: 'US' });
  if (!safeCountry) {
    return { success: false, error: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' };
  }

  const opts = typeof options === 'object' && options !== null ? options : {};
  const skipCacheWrite = opts.skipCacheWrite === true;
  const baseFetch = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : pinterestFetch;

  try {
    if (typeof sql === 'function' && !force) {
      const rows = await sql`
        SELECT payload
        FROM trends_cache
        WHERE cache_kind = 'term_images'
          AND country = ${safeCountry}
          AND filter_key = ${cleanTerm}
          AND expires_at > NOW()
        LIMIT 1;
      `;
      const cachedImages = backfillCollageImagesFromPopularPins(rows?.[0]?.payload?.images, [], MAX_COLLAGE_IMAGES);
      if (cachedImages.length > 0) {
        return finalizePopularPinsPayload({
          term: cleanTerm,
          collageImages: cachedImages,
          extra: { cached: true, cache_source: 'trends_cache' }
        });
      }
    }

    let transportErr = null;
    let upstreamStatus = null;
    const trackedFetch = async (url, init) => {
      try {
        const res = await baseFetch(url, init);
        if (res && !res.ok) upstreamStatus = Number(res.status) || 500;
        return res;
      } catch (err) {
        transportErr = err;
        throw err;
      }
    };

    const rawImages = await fetchTrendsTermImages(cleanTerm, safeCountry, {
      force: true,
      signal: opts.signal || null,
      timeoutMs: opts.timeoutMs,
      fetchImpl: trackedFetch
    });

    if (transportErr) {
      if (isRethrowablePgError(transportErr)) throw transportErr;
      return { success: false, error: redactSecrets(transportErr?.message || String(transportErr)) };
    }

    const cleanImages = backfillCollageImagesFromPopularPins(rawImages, [], MAX_COLLAGE_IMAGES);
    if (cleanImages.length === 0 && upstreamStatus !== null && upstreamStatus >= 400) {
      return { success: false, error: `Pinterest Trends returned HTTP ${upstreamStatus}` };
    }

    if (typeof sql === 'function' && !skipCacheWrite && cleanImages.length > 0) {
      try {
        await setTrendsCacheEntry(sql, {
          cacheKind: 'term_images',
          country: safeCountry,
          filterKey: cleanTerm,
          payload: { images: cleanImages },
          ttlSeconds: 21600
        });
      } catch (cacheErr) {
        if (isRethrowablePgError(cacheErr)) throw cacheErr;
        console.warn(`[fetchPinterestTrendsPopularPins] trends_cache write failed for "${cleanTerm}":`, redactSecrets(cacheErr?.message || String(cacheErr)));
      }
    }

    return finalizePopularPinsPayload({
      term: cleanTerm,
      collageImages: cleanImages,
      extra: { cached: false }
    });
  } catch (err) {
    if (isRethrowablePgError(err)) throw err;
    return { success: false, error: redactSecrets(err?.message || String(err)) };
  }
}
