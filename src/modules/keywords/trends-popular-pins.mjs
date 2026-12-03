/**
 * Pinterest Trends Popular Pins & Wire Sanitization Helper (`< 120 LOC`)
 * Extracted from `trends-service.mjs` to enforce `< 485 LOC` module bounds.
 */

import {
  getStandardPinterestHeaders,
  pinterestFetch,
  extractCanonicalNumericPinId
} from '../../core/pinterest/index.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl, sanitizePopularPinsWire } from '../../domain/wire-sanitizer.mjs';
import { isCommercialOrAdPin } from './ad-filter.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { normalizeTrendCountry, fetchPinterestTrendsCollage } from './trends-interest.mjs';

const POPULAR_PIN_KEY_RE = /^(?:pin_id|id|title|image_url|link|destination_url|url|board_url|saves|save_count|domain)$/i;

export function sanitizePopularPinsList(pins, { decodeText = true } = {}) {
  if (!Array.isArray(pins)) return [];
  const cleaned = sanitizePopularPinsWire(pins, { keepEmptyUrlStrings: true, decodeText })
    .filter((pin) => {
      if (!pin || typeof pin !== 'object' || Array.isArray(pin)) return false;
      return Object.keys(pin).some((k) => POPULAR_PIN_KEY_RE.test(k));
    })
    .map((pin) => {
      const out = { ...pin };
      if ('image_url' in pin) out.image_url = sanitizeHttpUrl(toSafePrimitiveString(pin.image_url));
      const pinIdStr = toSafePrimitiveString(pin.pin_id).trim();
      const fallbackPinUrl = /^\d+$/.test(pinIdStr)
        ? `https://www.pinterest.com/pin/${pinIdStr}/`
        : '';
      if ('link' in pin) out.link = sanitizeHttpUrl(toSafePrimitiveString(pin.link), { allowRelative: false }) || fallbackPinUrl;
      if ('destination_url' in pin) out.destination_url = sanitizeDestinationUrl(toSafePrimitiveString(pin.destination_url));
      return decodeText ? markWireDecoded(out) : out;
    });
  return decodeText ? markWireDecoded(cleaned) : cleaned;
}

export async function fetchPinterestTrendsPopularPins(sql, term, country = 'US', force = false, options = {}) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm) return { success: false, error: 'Term is required' };
  const safeCountry = normalizeTrendCountry(country, { defaultCountry: 'US' });
  if (!safeCountry) {
    return { success: false, error: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' };
  }
  const rawCookie = typeof options === 'string' ? options.trim() : String(options?.cookie || options?.rawCookie || '').trim();

  if (sql && !force) {
    try {
      const [kw] = await sql`SELECT id, popular_pins FROM tracked_keywords WHERE LOWER(keyword) = ${cleanTerm} LIMIT 1;`;
      if (kw && Array.isArray(kw.popular_pins) && kw.popular_pins.length > 0) {
        const collageImages = await fetchPinterestTrendsCollage(cleanTerm, safeCountry);
        return { success: true, term: cleanTerm, popular_pins: sanitizePopularPinsList(kw.popular_pins), collage_images: collageImages, cached: true };
      }
    } catch (_) {}
  }

  const searchQuery = encodeURIComponent(cleanTerm);
  const url = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=${encodeURIComponent(`/search/pins/?q=${cleanTerm}`)}&data=${encodeURIComponent(JSON.stringify({ options: { query: cleanTerm, scope: 'pins', page_size: 12 }, context: {} }))}`;
  const headers = getStandardPinterestHeaders({
    zone: 'AUTH_COOKIE',
    cookie: rawCookie,
    referer: `https://www.pinterest.com/search/pins/?q=${searchQuery}`,
    extraHeaders: { 'x-pinterest-pws-handler': 'www/search/pins.js' }
  });

  let res;
  try {
    res = await pinterestFetch(url, { zone: 'AUTH_COOKIE', cookie: rawCookie, headers, timeoutMs: 7000 });
    if (res.status === 401 || res.status === 412) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      const guestHeaders = getStandardPinterestHeaders({
        zone: 'ZERO_COOKIE',
        referer: `https://www.pinterest.com/search/pins/?q=${searchQuery}`,
        extraHeaders: { 'x-pinterest-pws-handler': 'www/search/pins.js' }
      });
      res = await pinterestFetch(url, { zone: 'ZERO_COOKIE', headers: guestHeaders, timeoutMs: 7000 });
    }
    if (!res.ok) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return { success: false, error: `Pinterest returned HTTP ${res.status}` };
    }
    const data = await res.json();
    const rawResults = data?.resource_response?.data?.results || [];
    const popularPins = [];
    for (const item of rawResults) {
      if (!item || item.type !== 'pin' || item.format === 'Related Interests' || isCommercialOrAdPin(item)) continue;
      const id = extractCanonicalNumericPinId(item);
      if (!id) continue;
      const rawImg = item.images?.['736x']?.url || item.images?.orig?.url || item.images?.['474x']?.url || item.images?.['236x']?.url || '';
      const img = sanitizeHttpUrl(String(rawImg));
      if (!img) continue;
      const safeLink = sanitizeHttpUrl(String(item.link || '')) || `https://www.pinterest.com/pin/${id}/`;
      let rawTitle = toSafePrimitiveString(item.title || item.grid_title || '').trim();
      if (!rawTitle && safeLink) {
        const slug = safeLink.split('/').filter(Boolean).pop() || '';
        rawTitle = slug.replace(/[-_]+/g, ' ').replace(/\.[a-z]+$/i, '').trim();
      }
      popularPins.push({
        pin_id: id,
        title: rawTitle || `${cleanTerm} Pin`,
        image_url: img,
        link: safeLink,
        domain: item.domain || '',
        saves: Number(item.aggregated_pin_data?.aggregated_stats?.saves || item.save_count || 0)
      });
    }

    if (sql && popularPins.length > 0) {
      await sql`UPDATE tracked_keywords SET popular_pins = ${jsonbParam(sql, popularPins)}, updated_at = NOW() WHERE LOWER(keyword) = ${cleanTerm};`.catch(() => {});
    }

    const collageImages = await fetchPinterestTrendsCollage(cleanTerm, safeCountry);
    return { success: true, term: cleanTerm, popular_pins: sanitizePopularPinsList(popularPins), collage_images: collageImages, cached: false };
  } catch (err) {
    return { success: false, error: err.message };
  }
}
