/**
 * src/modules/keywords/visual-lens-live.mjs
 *
 * Engine-aware Live Page-1 Related Pins Preview Fetcher (`< 160 LOC`).
 * Shared by `serp-visual-lens.mjs` (`GET /api/keywords/visual-search`) and
 * `GET /api/pins/:pin_id/related-pins?preview=true`.
 *
 * Respects `pin_graph_rules.engine_mode`:
 * - `'seo_pure'` (Default): `RelatedPinFeedResource/get` (`_auth=1`, `gated` omitted; graceful skip on missing cookie / 401 / 412).
 * - `'personalized'`: `RelatedModulesResource/get` (Auth -> Guest fallback).
 * - `'both'`: `RelatedPinFeedResource/get` prioritized first, merged & deduplicated with `RelatedModulesResource/get`.
 */

import {
  CircuitBreakerOpenError,
  formatPinterestAuthCookie,
  getStandardPinterestHeaders,
  pinterestFetch,
  extractCanonicalNumericPinId
} from '../../core/pinterest/index.mjs';
import { isContainer } from '../../core/pinterest/pin-formatter-annotations.mjs';
import { normalizeRelatedPinEngineMode } from '../workspaces/settings-helpers.mjs';
import {
  RELATED_ENGINE_KEYS,
  buildRelatedPinFeedUrl,
  buildRelatedModulesUrl,
  resolveRelatedEngineSequence,
  extractRelatedPinFeedItems
} from '../related-pins/engine-requests.mjs';

function unpackRelatedModulePins(items = []) {
  const out = [];
  for (const entity of (Array.isArray(items) ? items : [])) {
    if (!entity || typeof entity !== 'object') continue;
    if (Array.isArray(entity.pins)) out.push(...entity.pins);
    if (Array.isArray(entity.objects)) out.push(...entity.objects);
    if (Array.isArray(entity.items)) out.push(...entity.items);
    if (!isContainer(entity)) out.push(entity);
  }
  return out;
}

async function fetchSingleRelatedPreviewRequest(targetUrl, cleanPin, { useCookie, cookie, fetchImpl }) {
  const zone = useCookie ? 'AUTH_COOKIE' : 'ZERO_COOKIE';
  const headers = getStandardPinterestHeaders({
    zone,
    cookie: useCookie ? cookie : '',
    referer: `https://www.pinterest.com/pin/${cleanPin}/`,
    extra: {
      'x-pinterest-pws-handler': 'www/pin/[id].js',
      'X-Pinterest-AppState': 'active',
      'X-Pinterest-Source-Url': `/pin/${cleanPin}/`,
      Origin: 'https://www.pinterest.com',
      'Screen-Dpr': '1'
    }
  });
  let res;
  try {
    res = await fetchImpl(targetUrl, {
      zone,
      cookie: useCookie ? cookie : '',
      headers,
      timeoutMs: 8000
    });
    if (res.status === 401 || res.status === 412) {
      return { ok: false, status: res.status, authRequired: true, data: null };
    }
    if (!res.ok) return { ok: false, status: res.status, authRequired: false, data: null };
    const data = await res.json();
    return { ok: true, status: res.status, authRequired: false, data };
  } catch (err) {
    if (err instanceof CircuitBreakerOpenError || err?.code === 'CIRCUIT_BREAKER_OPEN') {
      throw err;
    }
    return { ok: false, status: 0, authRequired: false, data: null };
  } finally {
    if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
  }
}

/**
 * Fetches live page-1 related pin items according to `engineMode` (`seo_pure` | `personalized` | `both`).
 * Strictly omits `gated` on every request and never trips host circuit breakers on missing/401/412 auth.
 */
export async function fetchLiveRelatedPinsPreview(cleanPin, {
  cookie = '',
  engineMode = 'seo_pure',
  fetchImpl = pinterestFetch
} = {}) {
  const mode = normalizeRelatedPinEngineMode(engineMode, 'seo_pure');
  const authCookie = formatPinterestAuthCookie(cookie);
  const hasCookie = Boolean(authCookie);
  const engines = resolveRelatedEngineSequence(mode);

  const mergedPins = [];
  const seenIds = new Set([String(cleanPin)]);
  const enginesUsed = [];
  let authRequiredSkipped = false;

  const appendPins = (rawList, provenanceEngine) => {
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const pid = extractCanonicalNumericPinId(item);
      if (!pid || seenIds.has(pid)) continue;
      seenIds.add(pid);
      mergedPins.push({ ...item, _preview_provenance_engine: provenanceEngine });
    }
  };

  const fetchRelatedModulesPreview = async ({ allowAuth = true, fallbackLabel = false } = {}) => {
    const modUrl = buildRelatedModulesUrl(cleanPin, { pageSize: 24 });
    let modData = null;
    let modAuthUsed = false;
    if (allowAuth && hasCookie) {
      const authRes = await fetchSingleRelatedPreviewRequest(modUrl, cleanPin, {
        useCookie: true,
        cookie: authCookie,
        fetchImpl
      });
      if (authRes.ok && authRes.data) {
        const rawItems = authRes.data?.resource_response?.data || [];
        if (Array.isArray(rawItems) && rawItems.length > 0) {
          modData = rawItems;
          modAuthUsed = true;
        }
      }
    }
    if (!modData) {
      const guestRes = await fetchSingleRelatedPreviewRequest(modUrl, cleanPin, {
        useCookie: false,
        cookie: '',
        fetchImpl
      });
      if (guestRes.ok && guestRes.data) {
        const rawItems = guestRes.data?.resource_response?.data || [];
        if (Array.isArray(rawItems) && rawItems.length > 0) {
          modData = rawItems;
        }
      }
    }
    if (modData) {
      enginesUsed.push(
        fallbackLabel
          ? 'related_modules_guest_fallback'
          : (modAuthUsed ? 'related_modules_auth' : 'related_modules_guest')
      );
      appendPins(unpackRelatedModulePins(modData), 'P2P_TWO_TOWER');
    }
  };

  for (const engineKey of engines) {
    if (engineKey === RELATED_ENGINE_KEYS.SEO_PURE) {
      if (!hasCookie) {
        authRequiredSkipped = true;
        continue;
      }
      const seoUrl = buildRelatedPinFeedUrl(cleanPin, { pageSize: 25 });
      const seoRes = await fetchSingleRelatedPreviewRequest(seoUrl, cleanPin, {
        useCookie: true,
        cookie: authCookie,
        fetchImpl
      });
      if (seoRes.authRequired) {
        authRequiredSkipped = true;
        continue;
      }
      if (seoRes.ok && seoRes.data) {
        const pins = extractRelatedPinFeedItems(seoRes.data, cleanPin);
        if (pins.length > 0) {
          enginesUsed.push('related_pin_feed');
          appendPins(pins, 'P2P_SEO_PURE');
        }
      }
      continue;
    }

    await fetchRelatedModulesPreview({ allowAuth: true, fallbackLabel: false });
  }

  // Graceful Guest fallback: `RelatedPinFeedResource` is strictly auth-only (never called unauthenticated),
  // so when `seo_pure` is skipped due to missing/expired cookie, degrade cleanly to Guest `RelatedModulesResource`.
  if (mode === 'seo_pure' && authRequiredSkipped && mergedPins.length === 0) {
    await fetchRelatedModulesPreview({ allowAuth: false, fallbackLabel: true });
  }

  let sourceMode;
  if (mode === 'both') {
    sourceMode = enginesUsed.length > 0 ? 'related_dual_merge_preview' : (authRequiredSkipped ? 'related_pin_feed_auth_required' : 'related_dual_merge_preview');
  } else if (mode === 'seo_pure') {
    sourceMode = enginesUsed.includes('related_pin_feed')
      ? 'related_pin_feed_seo_preview'
      : (enginesUsed.includes('related_modules_guest_fallback')
          ? 'related_modules_guest_fallback'
          : (authRequiredSkipped ? 'related_pin_feed_auth_required' : 'related_pin_feed_seo_preview'));
  } else {
    sourceMode = enginesUsed.includes('related_modules_auth')
      ? 'related_modules_auth_preview'
      : 'related_modules_guest_preview';
  }

  return {
    items: mergedPins,
    sourceMode,
    engineMode: mode,
    enginesUsed,
    authRequiredSkipped
  };
}
