/**
 * src/core/pinterest/urls.mjs
 *
 * Pinterest Destination URL Canonicalization, Global Save Counter (urls/count.json),
 * and pin.it Shortlink Redirect Resolver.
 */

import { PINTEREST_ORIGINS } from '../../lib/pinterest-hosts.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { registerWorkspaceCache } from '../../lib/cache-registry.mjs';
import { cancelResponseBody, readBoundedResponseText } from '../../lib/bounded-response.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { getStandardPinterestHeaders, getDefaultDispatcher, pinterestFetch } from './client.mjs';

const MAX_COUNT_JSON_BYTES = 2 * 1024 * 1024;
const URL_SAVES_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const SHORTLINK_SLUG_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** Canonical `widgets.pinterest.com/v3/pidgets/pins/info/` batch endpoint URL builder. */
export function buildPidgetsPinsInfoUrl(pinIds) {
  const ids = (Array.isArray(pinIds) ? pinIds : [pinIds])
    .map((id) => String(id ?? '').trim())
    .filter(Boolean);
  return `${PINTEREST_ORIGINS.WIDGETS}/v3/pidgets/pins/info/?pin_ids=${ids.map(encodeURIComponent).join(',')}`;
}

/** Canonical `widgets.pinterest.com/v3/pidgets/users/:username/pins/` endpoint URL builder. */
export function buildPidgetsUserPinsUrl(username) {
  const cleanUser = String(username ?? '').trim().replace(/^@+/, '').trim().toLowerCase();
  return `${PINTEREST_ORIGINS.WIDGETS}/v3/pidgets/users/${encodeURIComponent(cleanUser)}/pins/`;
}

/** Canonical `widgets.pinterest.com/v3/pidgets/boards/:username/:slug/pins/` endpoint URL builder. */
export function buildPidgetsBoardPinsUrl(username, boardSlug) {
  const cleanUser = String(username ?? '').trim().replace(/^@+/, '').trim().toLowerCase();
  const cleanSlug = String(boardSlug ?? '').trim();
  return `${PINTEREST_ORIGINS.WIDGETS}/v3/pidgets/boards/${encodeURIComponent(cleanUser)}/${encodeURIComponent(cleanSlug)}/pins/`;
}

/** Canonical `widgets.pinterest.com/v3/pidgets/sections/:sectionId/pins/` endpoint URL builder. */
export function buildPidgetsSectionPinsUrl(sectionId) {
  const cleanSectionId = String(sectionId ?? '').trim();
  return `${PINTEREST_ORIGINS.WIDGETS}/v3/pidgets/sections/${encodeURIComponent(cleanSectionId)}/pins/`;
}

const urlSavesMemoryCache = registerWorkspaceCache(
  'urlSavesMemoryCache',
  new TtlSingleflightCache({
    maxEntries: 2000,
    maxBytes: 4 * 1024 * 1024,
    defaultTtlMs: URL_SAVES_CACHE_TTL_MS
  }),
  { scope: 'url_saves', workspaceScoped: false }
);

/**
 * Normalizes a pin's exact outbound destination URL for `api.pinterest.com/v1/urls/count.json`
 * WITHOUT stripping `?query` parameters or `#hash` fragments (e.g. `/#more-3465` preserved verbatim).
 * Lowercases scheme + hostname, strips default `:80`/`:443`, and preserves exact pathname & trailing slash.
 */
export function normalizeExactPinUrlForCount(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const sanitized = sanitizeDestinationUrl(rawUrl) || '';
  if (!sanitized) return '';
  try {
    const parsed = new URL(sanitized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const proto = parsed.protocol.toLowerCase();
    const hostname = parsed.hostname.toLowerCase();
    const port = parsed.port && !((proto === 'http:' && parsed.port === '80') || (proto === 'https:' && parsed.port === '443'))
      ? `:${parsed.port}`
      : '';
    const auth = parsed.username
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
      : '';
    return `${proto}//${auth}${hostname}${port}${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch (_) {
    return sanitized;
  }
}

/**
 * Canonicalizes destination article URLs for article-level grouping lookups.
 * Strips `#hash` fragments and known tracking/UTM parameters while lowercasing host.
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
 * Queries the global Pinterest save counter for an exact destination URL via urls/count.json.
 * Preserves exact pathname, trailing slash, `?query`, and `#hash` verbatim and keys
 * `urlSavesMemoryCache` strictly by `exactUrl`.
 *
 * @param {string} rawUrl - Target exact pin destination URL
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, url: string, echoed_url?: string|null, count: number, error?: string }>}
 */
export async function fetchUrlGlobalSaves(rawUrl, options = {}) {
  const exactUrl = normalizeExactPinUrlForCount(rawUrl);
  if (!exactUrl) {
    return { ok: false, url: '', count: 0, error: 'invalid_url' };
  }

  const bypassCache = Boolean(options.bypassCache || options.force);
  const executeFetch = async () => {
    const endpoint = `${PINTEREST_ORIGINS.API}/v1/urls/count.json?url=${encodeURIComponent(exactUrl)}`;
    const dispatcher = options.dispatcher || getDefaultDispatcher(endpoint);
    const timeoutMs = options.timeoutMs || 8000;

    try {
      const res = await pinterestFetch(endpoint, {
        zone: 'ZERO_COOKIE',
        headers: getStandardPinterestHeaders({ zone: 'ZERO_COOKIE', referer: '' }),
        timeoutMs,
        signal: options.signal,
        ...(options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {}),
        dispatcher
      });

      if (!res.ok) {
        await cancelResponseBody(res);
        return { ok: false, url: exactUrl, count: 0, status: res.status, error: `http_${res.status}` };
      }

      let text;
      try {
        text = await readBoundedResponseText(res, MAX_COUNT_JSON_BYTES);
      } catch (readErr) {
        if (readErr?.code === 'RESPONSE_TOO_LARGE') {
          return { ok: false, url: exactUrl, count: 0, error: 'response_too_large' };
        }
        throw readErr;
      }
      const parsePayload = (rawJson) => {
        const parsed = JSON.parse(rawJson);
        const count = Number(parsed?.count || 0);
        const echoedRaw = typeof parsed?.url === 'string' && parsed.url.trim() ? parsed.url.trim() : '';
        const echoedUrl = echoedRaw ? (normalizeExactPinUrlForCount(echoedRaw) || echoedRaw) : null;
        return {
          ok: true,
          url: exactUrl,
          echoed_url: echoedUrl,
          count: Number.isFinite(count) && count >= 0 ? count : 0
        };
      };

      const jsonpPrefix = 'receiveCount(';
      const prefixIdx = text.indexOf(jsonpPrefix);
      if (prefixIdx !== -1) {
        const closeParenIdx = text.lastIndexOf(')');
        if (closeParenIdx > prefixIdx + jsonpPrefix.length) {
          const inner = text.slice(prefixIdx + jsonpPrefix.length, closeParenIdx).trim();
          if (inner.startsWith('{') && inner.endsWith('}')) {
            try {
              return parsePayload(inner);
            } catch (_) {}
          }
        }
      }

      try {
        return parsePayload(text);
      } catch (_) {}

      return { ok: false, url: exactUrl, count: 0, error: 'jsonp_parse_failed' };
    } catch (err) {
      return { ok: false, url: exactUrl, count: 0, error: err.message };
    }
  };

  if (options.signal || options.circuitBreaker !== undefined) {
    if (!bypassCache) {
      const cached = urlSavesMemoryCache.get(exactUrl);
      if (cached && cached.ok) return { ...cached };
    }
    const epochSnapshot = urlSavesMemoryCache.captureEpochSnapshot(exactUrl);
    const fresh = await executeFetch();
    if (fresh.ok) urlSavesMemoryCache.set(exactUrl, fresh, { epochSnapshot });
    return fresh;
  }

  const resolved = await urlSavesMemoryCache.getOrFetch(exactUrl, executeFetch, {
    forceRefresh: bypassCache,
    shouldCache: (val) => Boolean(val && val.ok)
  });
  return resolved ? { ...resolved } : { ok: false, url: exactUrl, count: 0, error: 'fetch_failed' };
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

  let candidateSlug = '';
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const host = parsed.hostname.toLowerCase();
      if (host !== 'pin.it' && host !== 'www.pin.it') {
        return { ok: false, pin_id: null, resolved_url: '', slug: '', error: 'invalid_shortlink' };
      }
      const hostPos = (raw.indexOf('\u0130') === -1 ? raw : raw.replace(/\u0130/g, 'i')).toLowerCase().indexOf(parsed.host.toLowerCase());
      const rawPath = hostPos !== -1
        ? raw.slice(hostPos + parsed.host.length).split(/[?#]/)[0]
        : parsed.pathname;
      const rawSegments = rawPath.split('/').filter(Boolean);
      if (rawSegments.length !== 1) {
        return { ok: false, pin_id: null, resolved_url: '', slug: '', error: 'invalid_shortlink' };
      }
      candidateSlug = rawSegments[0];
    } catch (_) {
      return { ok: false, pin_id: null, resolved_url: '', slug: '', error: 'invalid_shortlink' };
    }
  } else {
    const stripped = raw.replace(/^(?:www\.)?pin\.it\//i, '').split(/[?#]/)[0].replace(/\/+$/, '');
    if (stripped.includes('/')) {
      return { ok: false, pin_id: null, resolved_url: '', slug: '', error: 'invalid_shortlink' };
    }
    candidateSlug = stripped.trim();
  }

  const cleanSlug = SHORTLINK_SLUG_RE.test(candidateSlug) ? candidateSlug : '';
  if (!cleanSlug) {
    return { ok: false, pin_id: null, resolved_url: '', slug: '', error: 'invalid_shortlink' };
  }

  const endpoint = `${PINTEREST_ORIGINS.API}/url_shortener/${encodeURIComponent(cleanSlug)}/redirect/`;
  const dispatcher = options.dispatcher || getDefaultDispatcher(endpoint);
  const timeoutMs = options.timeoutMs || 6000;

  try {
    const res = await pinterestFetch(endpoint, {
      method: 'GET',
      zone: 'ZERO_COOKIE',
      headers: getStandardPinterestHeaders({ zone: 'ZERO_COOKIE', referer: '' }),
      redirect: 'manual',
      timeoutMs,
      signal: options.signal,
      ...(options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {}),
      dispatcher
    });

    const location = res.headers.get('location') || '';
    await cancelResponseBody(res);

    if (location) {
      const safeResolvedUrl = sanitizeHttpUrl(location);
      const pinMatch = location.match(/\/pin\/(\d{10,30})(?:\/|[?#]|$)/);
      if (pinMatch && pinMatch[1]) {
        return {
          ok: true,
          pin_id: pinMatch[1],
          resolved_url: safeResolvedUrl || `${PINTEREST_ORIGINS.WWW}/pin/${pinMatch[1]}/`,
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
