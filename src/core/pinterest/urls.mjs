/**
 * src/core/pinterest/urls.mjs
 *
 * Pinterest Destination URL Canonicalization, Global Save Counter (urls/count.json),
 * and pin.it Shortlink Redirect Resolver.
 */

import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { PINTEREST_PAGE_HEADERS, getDefaultDispatcher, pinterestFetch } from './client.mjs';

const MAX_COUNT_JSON_BYTES = 2 * 1024 * 1024;

async function readBoundedResponseText(res, maxBytes = MAX_COUNT_JSON_BYTES) {
  const rawContentLength = typeof res.headers?.get === 'function' ? res.headers.get('content-length') : null;
  if (rawContentLength !== null && rawContentLength !== '') {
    const declaredLen = Number(rawContentLength);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      if (res.body && typeof res.body.cancel === 'function') {
        await res.body.cancel().catch(() => {});
      }
      return { ok: false, text: '', error: 'response_too_large' };
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf = value instanceof Uint8Array
          ? value
          : (typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value));
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, text: '', error: 'response_too_large' };
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    return { ok: true, text: Buffer.concat(chunks, totalBytes).toString('utf8') };
  }

  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { ok: false, text: '', error: 'response_too_large' };
  }
  return { ok: true, text };
}

/**
 * Canonicalizes destination article URLs specifically for api.pinterest.com/v1/urls/count.json
 * Guarantees clean string-indexed key matching on Pinterest, defusing the 100% UTM Poisoning Trap.
 */
export function canonicalizeArticleUrlForCount(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const sanitized = sanitizeDestinationUrl(rawUrl) || null;
  if (!sanitized) return '';
  try {
    const parsed = new URL(sanitized);
    parsed.hash = '';
    parsed.hostname = parsed.hostname.toLowerCase();

    const trackingParams = new Set([
      'fbclid', 'gclid', 'yclid', 'mc_cid', 'mc_eid', '_gl', 'pin_it', 'epik', 'ref', 'sref', 'share'
    ]);
    for (const key of [...parsed.searchParams.keys()]) {
      const lowerKey = key.toLowerCase();
      if (lowerKey.startsWith('utm_') || trackingParams.has(lowerKey)) {
        parsed.searchParams.delete(key);
      }
    }

    let res = parsed.toString();
    if (res.endsWith('?')) res = res.slice(0, -1);
    return res;
  } catch (_) {
    return sanitized;
  }
}

/**
 * Queries the global Pinterest save counter for any article destination URL via urls/count.json
 * Defuses 100% UTM Poisoning Trap via deep URL canonicalization.
 * Unpacks JSONP callback receiveCount({...}) safely via regex.
 *
 * @param {string} rawUrl - Target article URL
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, url: string, count: number, error?: string }>}
 */
export async function fetchUrlGlobalSaves(rawUrl, options = {}) {
  const cleanUrl = canonicalizeArticleUrlForCount(rawUrl);
  if (!cleanUrl) {
    return { ok: false, url: '', count: 0, error: 'invalid_url' };
  }
  const endpoint = `https://api.pinterest.com/v1/urls/count.json?url=${encodeURIComponent(cleanUrl)}`;
  const dispatcher = options.dispatcher || getDefaultDispatcher(endpoint);
  const timeoutMs = options.timeoutMs || 8000;

  try {
    const res = await pinterestFetch(endpoint, {
      zone: 'ZERO_COOKIE',
      headers: {
        ...PINTEREST_PAGE_HEADERS
      },
      timeoutMs,
      signal: options.signal,
      ...(options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {}),
      dispatcher
    });

    if (!res.ok) {
      if (res.body) await res.body.cancel().catch(() => {});
      return { ok: false, url: cleanUrl, count: 0, status: res.status, error: `http_${res.status}` };
    }

    const bodyRead = await readBoundedResponseText(res, MAX_COUNT_JSON_BYTES);
    if (!bodyRead.ok) {
      return { ok: false, url: cleanUrl, count: 0, error: bodyRead.error };
    }
    const text = bodyRead.text;
    const match = text.match(/receiveCount\(\s*(\{[\s\S]*\})\s*\)/);
    let count = 0;
    if (match && match[1]) {
      try {
        const parsed = JSON.parse(match[1]);
        count = Number(parsed.count || 0);
        return { ok: true, url: cleanUrl, count: Number.isFinite(count) ? count : 0 };
      } catch (_) {}
    }

    try {
      const parsed = JSON.parse(text);
      count = Number(parsed.count || 0);
      return { ok: true, url: cleanUrl, count: Number.isFinite(count) ? count : 0 };
    } catch (_) {}

    return { ok: false, url: cleanUrl, count: 0, error: 'jsonp_parse_failed' };
  } catch (err) {
    return { ok: false, url: cleanUrl, count: 0, error: err.message };
  }
}

/**
 * Resolves pin.it obfuscated shortlinks via direct HTTP redirect inspection
 * Extracts canonical Pin ID from Location header in <170ms without browser rendering.
 *
 * @param {string} inputUrlOrSlug - pin.it URL or alphanumeric shortlink slug
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, pin_id: string|null, resolved_url: string, slug: string, error?: string }>}
 */
export async function resolvePinterestShortlink(inputUrlOrSlug, options = {}) {
  const raw = String(inputUrlOrSlug || '').trim();
  if (!raw) {
    return { ok: false, pin_id: null, resolved_url: '', slug: '', error: 'invalid_shortlink' };
  }

  const slugMatch = raw.match(/pin\.it\/([a-zA-Z0-9_-]+)/i);
  const cleanSlug = slugMatch ? slugMatch[1] : raw.replace(/^https?:\/\//i, '').replace(/^pin\.it\//i, '').split('/')[0].split('?')[0].trim();
  if (!cleanSlug) {
    return { ok: false, pin_id: null, resolved_url: '', slug: '', error: 'invalid_shortlink' };
  }

  const endpoint = `https://api.pinterest.com/url_shortener/${encodeURIComponent(cleanSlug)}/redirect/`;
  const dispatcher = options.dispatcher || getDefaultDispatcher(endpoint);
  const timeoutMs = options.timeoutMs || 6000;

  try {
    const res = await pinterestFetch(endpoint, {
      method: 'GET',
      zone: 'ZERO_COOKIE',
      headers: {
        ...PINTEREST_PAGE_HEADERS
      },
      redirect: 'manual',
      timeoutMs,
      signal: options.signal,
      ...(options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {}),
      dispatcher
    });

    const location = res.headers.get('location') || '';
    if (res.body) await res.body.cancel().catch(() => {});

    if (location) {
      const safeResolvedUrl = sanitizeHttpUrl(location);
      const pinMatch = location.match(/\/pin\/(\d{10,30})(?:\/|[?#]|$)/);
      if (pinMatch && pinMatch[1]) {
        return {
          ok: true,
          pin_id: pinMatch[1],
          resolved_url: safeResolvedUrl || `https://www.pinterest.com/pin/${pinMatch[1]}/`,
          slug: cleanSlug
        };
      }
      return { ok: true, pin_id: null, resolved_url: safeResolvedUrl || '', slug: cleanSlug };
    }
    return { ok: false, pin_id: null, resolved_url: '', slug: cleanSlug, error: 'no_redirect_location' };
  } catch (err) {
    return { ok: false, pin_id: null, resolved_url: '', slug: cleanSlug, error: err.message };
  }
}
