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
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import { decodeHtmlEntities, extractImageSignature, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { markWireDecoded, sanitizeHttpUrl, sanitizePopularPinsWire } from '../../domain/wire-sanitizer.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { setTrendsCacheEntry } from './trends-cache.mjs';
import { normalizeTrendCountry } from './trends-interest.mjs';
import {
  isRethrowablePgError,
  resolveTrackedKeywordIdForTrends,
  resolvePinIdsByImageSignatures,
  upsertPopularPinsHistoryRows,
  queryKeywordPopularPinsHistoryRows,
  queryCachedTrendsTermImages
} from './trends-popular-pins-history-sql.mjs';

const SNOWFLAKE_PIN_ID_RE = /^[0-9]{10,30}$/;

const MAX_COLLAGE_IMAGES = 9;
const PINIMG_SIZE_RE = /\/(?:236|237|474|564)x\//;
const POPULAR_PIN_KEY_RE = /^(?:pin_id|resolved_pin_id|image_signature|id|title|image_url|image|link|url|source)$/i;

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

function buildPopularPinLink(resolvedPinId, hasDossier, searchLink) {
  if (hasDossier && resolvedPinId) return `/pin/${resolvedPinId}`;
  if (resolvedPinId) return `https://www.pinterest.com/pin/${resolvedPinId}/`;
  return searchLink;
}

function buildCollageEntries(collageImages = [], term = '', maxCount = MAX_COLLAGE_IMAGES, { decodeText = true, resolvedByUrl = null } = {}) {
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
    const hist = resolvedByUrl instanceof Map ? resolvedByUrl.get(img) : null;
    const sig = hist?.image_signature || extractImageSignature(null, img) || '';
    const rawResolvedPid = hist?.resolved_pin_id ? String(hist.resolved_pin_id).trim() : '';
    const resolvedPinId = SNOWFLAKE_PIN_ID_RE.test(rawResolvedPid) ? rawResolvedPid : '';
    const hasDossier = Boolean(resolvedPinId && hist?.has_dossier === true);
    entries.push(markWireDecoded({
      pin_id: resolvedPinId || '',
      ...(resolvedPinId ? { resolved_pin_id: resolvedPinId } : {}),
      has_dossier: hasDossier,
      ...(sig ? { image_signature: sig } : {}),
      ...(hist?.times_seen != null ? { times_seen: Number(hist.times_seen) } : {}),
      title: decodedTerm ? `${decodedTerm} Trend Pin` : 'Pinterest Trend Pin',
      image_url: img,
      link: buildPopularPinLink(resolvedPinId, hasDossier, searchLink),
      domain: '',
      saves: 0,
      save_count: 0,
      source: resolvedPinId ? 'trends_collage_resolved' : 'trends_collage'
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
    const rawResolved = pin.resolved_pin_id != null ? String(pin.resolved_pin_id).trim() : '';
    const resolvedPinId = SNOWFLAKE_PIN_ID_RE.test(rawResolved) ? rawResolved : '';
    const hasDossier = Boolean(resolvedPinId && pin.has_dossier === true);
    const sig = extractImageSignature(null, img) || (IMAGE_SIG_RE.test(String(pin.image_signature || '').trim()) ? String(pin.image_signature).trim().toLowerCase() : '');
    const entry = {
      pin_id: resolvedPinId || '',
      ...(resolvedPinId ? { resolved_pin_id: resolvedPinId } : {}),
      has_dossier: hasDossier,
      ...(sig ? { image_signature: sig } : {}),
      ...(pin.times_seen != null && Number.isFinite(Number(pin.times_seen)) ? { times_seen: Number(pin.times_seen) } : {}),
      title,
      image_url: img,
      link: buildPopularPinLink(resolvedPinId, hasDossier, buildSearchLinkForTerm(linkTerm, { decodeText: false })),
      domain: '',
      saves: 0,
      save_count: 0,
      source: resolvedPinId ? 'trends_collage_resolved' : 'trends_collage'
    };
    out.push(decodeText ? markWireDecoded(entry) : entry);
    if (out.length >= MAX_COLLAGE_IMAGES) break;
  }
  return decodeText ? markWireDecoded(out) : out;
}

export function buildEffectivePopularPins(popularPins = [], collageImages = [], term = '', { decodeText = true } = {}) {
  const resolvedByUrl = new Map();
  for (const p of (Array.isArray(popularPins) ? popularPins : [])) {
    const img = sanitizePinimg736xUrl(p?.image_url ?? p?.image ?? '');
    if (!img) continue;
    const rpid = p?.resolved_pin_id != null ? String(p.resolved_pin_id).trim() : '';
    const cleanRpid = SNOWFLAKE_PIN_ID_RE.test(rpid) ? rpid : '';
    const sig = extractImageSignature(null, img) || (IMAGE_SIG_RE.test(String(p?.image_signature || '').trim()) ? String(p.image_signature).trim().toLowerCase() : '');
    resolvedByUrl.set(img, {
      resolved_pin_id: cleanRpid,
      has_dossier: Boolean(cleanRpid && p?.has_dossier === true),
      image_signature: sig,
      ...(p?.times_seen != null ? { times_seen: Number(p.times_seen) } : {})
    });
  }
  const images = backfillCollageImagesFromPopularPins(collageImages, popularPins, MAX_COLLAGE_IMAGES);
  return buildCollageEntries(images, term, MAX_COLLAGE_IMAGES, { decodeText, resolvedByUrl });
}

export async function syncPopularPinsHistory(sql, { keywordId = null, term = '', country = 'US', collageImages = [], workspaceId = null } = {}) {
  if (typeof sql !== 'function') return new Map();
  const cleanImages = backfillCollageImagesFromPopularPins(collageImages, [], MAX_COLLAGE_IMAGES);
  if (cleanImages.length === 0) return new Map();
  const kid = await resolveTrackedKeywordIdForTrends(sql, { keywordId, term });
  if (!kid) return new Map();
  const safeCountry = normalizeTrendCountry(country, { defaultCountry: 'US' }) || 'US';

  const staged = cleanImages.map((img, idx) => ({
    slot_rank: idx + 1,
    image_url: img,
    image_signature: extractImageSignature(null, img) || ''
  }));
  const sigs = Array.from(new Set(staged.map((s) => s.image_signature).filter((s) => IMAGE_SIG_RE.test(s))));
  const sigToMeta = await resolvePinIdsByImageSignatures(sql, sigs, { workspaceId });

  const upsertRows = staged
    .filter((s) => IMAGE_SIG_RE.test(s.image_signature))
    .map((s) => ({
      slot_rank: s.slot_rank,
      image_url: s.image_url,
      image_signature: s.image_signature,
      resolved_pin_id: sigToMeta.get(s.image_signature)?.pin_id || null
    }));
  await upsertPopularPinsHistoryRows(sql, { keywordId: kid, country: safeCountry, upsertRows });

  const resolvedByUrl = new Map();
  for (const r of upsertRows) {
    const meta = sigToMeta.get(r.image_signature);
    resolvedByUrl.set(r.image_url, {
      image_signature: r.image_signature || '',
      resolved_pin_id: r.resolved_pin_id || null,
      has_dossier: Boolean(r.resolved_pin_id && meta?.has_dossier === true)
    });
  }
  return resolvedByUrl;
}

export async function loadKeywordPopularPinsHistory(sql, { keywordId, country = 'US', term = '', workspaceId = null } = {}) {
  const kid = Number(keywordId);
  if (typeof sql !== 'function' || !Number.isInteger(kid) || kid <= 0) return [];
  const safeCountry = normalizeTrendCountry(country, { defaultCountry: 'US' }) || 'US';
  const rows = await queryKeywordPopularPinsHistoryRows(sql, { keywordId: kid, country: safeCountry, workspaceId });

  const cleanTerm = toSafePrimitiveString(term).trim();
  const searchLink = buildSearchLinkForTerm(cleanTerm, { decodeText: true });
  return markWireDecoded((Array.isArray(rows) ? rows : []).map((r) => {
    const img = sanitizePinimg736xUrl(r.image_url);
    const sig = String(r.image_signature || extractImageSignature(null, img) || '').toLowerCase();
    const rawPid = r.resolved_pin_id ? String(r.resolved_pin_id).trim() : '';
    const resolvedPid = SNOWFLAKE_PIN_ID_RE.test(rawPid) ? rawPid : '';
    const hasDossier = Boolean(resolvedPid && r.has_dossier === true);
    return markWireDecoded({
      pin_id: resolvedPid || '',
      resolved_pin_id: resolvedPid || null,
      has_dossier: hasDossier,
      image_signature: sig || null,
      times_seen: Math.max(1, Number(r.times_seen || 1)),
      title: cleanTerm ? `${cleanTerm} Trend Pin` : 'Pinterest Trend Pin',
      image_url: img,
      link: buildPopularPinLink(resolvedPid, hasDossier, searchLink),
      domain: '',
      saves: 0,
      save_count: 0,
      slot_rank: Number(r.slot_rank || 0),
      recorded_date: r.recorded_date || null,
      source: resolvedPid ? 'trends_collage_resolved' : 'trends_collage'
    });
  }).filter((x) => x.image_url));
}

function finalizePopularPinsPayload({ term, collageImages, resolvedByUrl = null, extra = {} }) {
  const cleanImages = backfillCollageImagesFromPopularPins(collageImages, [], MAX_COLLAGE_IMAGES);
  const entries = buildCollageEntries(cleanImages, term, MAX_COLLAGE_IMAGES, { resolvedByUrl });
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
  const keywordId = opts.keywordId ?? opts.keyword_id ?? null;
  const workspaceId = opts.workspaceId ?? opts.workspace_id ?? null;
  const baseFetch = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : pinterestFetch;

  try {
    if (typeof sql === 'function' && !force) {
      const rawCachedImages = await queryCachedTrendsTermImages(sql, { country: safeCountry, cleanTerm });
      const cachedImages = backfillCollageImagesFromPopularPins(rawCachedImages, [], MAX_COLLAGE_IMAGES);
      if (cachedImages.length > 0) {
        const resolvedByUrl = !skipCacheWrite
          ? await syncPopularPinsHistory(sql, { keywordId, term: cleanTerm, country: safeCountry, collageImages: cachedImages, workspaceId })
          : null;
        return finalizePopularPinsPayload({
          term: cleanTerm,
          collageImages: cachedImages,
          resolvedByUrl,
          extra: { cached: true, cache_source: 'trends_cache' }
        });
      }
      if (keywordId) {
        const histEntries = await loadKeywordPopularPinsHistory(sql, { keywordId, country: safeCountry, term: cleanTerm, workspaceId });
        if (histEntries.length > 0) {
          return {
            success: true,
            term: cleanTerm,
            source: 'keyword_popular_pins_history',
            popular_pins: histEntries,
            effective_popular_pins: histEntries,
            collage_images: histEntries.map((h) => h.image_url).filter(Boolean),
            cached: true,
            cache_source: 'keyword_popular_pins_history'
          };
        }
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

    let resolvedByUrl = null;
    if (typeof sql === 'function' && !skipCacheWrite && cleanImages.length > 0) {
      try {
        await setTrendsCacheEntry(sql, {
          cacheKind: 'term_images',
          country: safeCountry,
          filterKey: cleanTerm,
          payload: { images: cleanImages },
          ttlSeconds: 21600
        });
        resolvedByUrl = await syncPopularPinsHistory(sql, {
          keywordId, term: cleanTerm, country: safeCountry, collageImages: cleanImages, workspaceId
        });
      } catch (cacheErr) {
        if (isRethrowablePgError(cacheErr)) throw cacheErr;
        console.warn(`[fetchPinterestTrendsPopularPins] trends_cache write failed for "${cleanTerm}":`, redactSecrets(cacheErr?.message || String(cacheErr)));
      }
    }

    return finalizePopularPinsPayload({
      term: cleanTerm,
      collageImages: cleanImages,
      resolvedByUrl,
      extra: { cached: false }
    });
  } catch (err) {
    if (isRethrowablePgError(err)) throw err;
    return { success: false, error: redactSecrets(err?.message || String(err)) };
  }
}
