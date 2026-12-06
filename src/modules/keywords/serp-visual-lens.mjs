/**
 * src/modules/keywords/serp-visual-lens.mjs
 *
 * Extracted Visual Similarity Lens service (`fetchVisualSearchLens`, `< 500 LOC`).
 * Reads seed metadata directly from `universal_master_pins` SSOT.
 */

import { getCachedVisualSearchMatches, setCachedVisualSearchMatches } from './visual-lens-cache.mjs';
import {
  extractPinData,
  getStandardPinterestHeaders,
  PINTEREST_PAGE_HEADERS,
  pinterestFetch,
  extractCanonicalNumericPinId
} from '../../core/pinterest/index.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import {
  isWireDecoded,
  markWireDecoded,
  sanitizeHttpUrl,
  sanitizeWireMetadata,
  sanitizeWireAnnotations
} from '../../domain/wire-sanitizer.mjs';
import { extractPinTitle } from './analytics.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';

function sanitizeSeedPin(seed, { decodeText = true } = {}) {
  if (!seed || typeof seed !== 'object') return seed || null;
  const skip = !decodeText || isWireDecoded(seed);
  const out = {
    ...seed,
    title: seed.title != null ? (skip ? String(seed.title) : decodeHtmlEntities(String(seed.title))) : seed.title,
    image_url: seed.image_url ? (sanitizeHttpUrl(String(seed.image_url)) || null) : null
  };
  if ('destination_url' in out && out.destination_url != null) {
    out.destination_url = sanitizeHttpUrl(String(out.destination_url)) || '';
  }
  if ('metadata' in out && out.metadata != null) {
    out.metadata = sanitizeWireMetadata(out.metadata, { fallback: {}, decodeText });
  }
  if ('visual_annotations' in out && out.visual_annotations != null) {
    out.visual_annotations = sanitizeWireAnnotations(out.visual_annotations, 0, { decodeText });
  }
  return (decodeText || isWireDecoded(seed)) ? markWireDecoded(out) : out;
}

function sanitizeVisualMatches(matches, { decodeText = true } = {}) {
  if (!Array.isArray(matches)) return [];
  return matches.map((m) => {
    if (!m || typeof m !== 'object') return m;
    const skip = !decodeText || isWireDecoded(m);
    const out = {
      ...m,
      title: m.title != null ? (skip ? String(m.title) : decodeHtmlEntities(String(m.title))) : m.title,
      image_url: m.image_url ? sanitizeHttpUrl(String(m.image_url)) : '',
      destination_url: m.destination_url ? sanitizeHttpUrl(String(m.destination_url)) : ''
    };
    if ('metadata' in out && out.metadata != null) {
      out.metadata = sanitizeWireMetadata(out.metadata, { fallback: {}, decodeText });
    }
    if ('visual_annotations' in out && out.visual_annotations != null) {
      out.visual_annotations = sanitizeWireAnnotations(out.visual_annotations, 0, { decodeText });
    }
    return decodeText ? markWireDecoded(out) : out;
  });
}

const VISUAL_CACHE_MAX = 500;
const VISUAL_TTL_MS = 15 * 60 * 1000;
const visualSearchCache = new TtlSingleflightCache({
  maxEntries: VISUAL_CACHE_MAX,
  defaultTtlMs: VISUAL_TTL_MS
});

async function lookupSeedPinRow(sql, cleanPin) {
  if (!sql) return null;
  try {
    const [row] = await sql`
      SELECT pin_id, title, image_url, clean_domain AS domain, save_count
      FROM universal_master_pins
      WHERE pin_id = ${cleanPin}
      LIMIT 1;
    `;
    return row || null;
  } catch (err) {
    console.warn(`[fetchVisualSearchLens] Seed pin lookup warning for ${cleanPin}:`, err?.message || err);
    return null;
  }
}

export async function fetchVisualSearchLens(
  sql,
  pinId,
  cookie = null,
  env = null,
  options = {}
) {
  const cleanPin = String(pinId || '').trim();
  if (!cleanPin) throw new Error('Pin ID is required for Visual Lens');
  const wid = parsePositiveWorkspaceId(options?.workspaceId ?? options?.workspace_id ?? env?.workspaceId) || DEFAULT_WORKSPACE_ID;
  const cacheKey = `ws:${wid}:${cleanPin}`;
  const wsOpts = { workspaceId: wid };

  const l1Hit = visualSearchCache.get(cacheKey);
  if (l1Hit) {
    return {
      success: true,
      pin_id: cleanPin,
      matches: sanitizeVisualMatches(l1Hit.matches),
      seed_pin: sanitizeSeedPin(l1Hit.seed_pin),
      cached: true
    };
  }

  const dbCached = await getCachedVisualSearchMatches(sql, cleanPin, wsOpts);
  if (dbCached) {
    const rawSeedPin = sanitizeSeedPin(dbCached.seed_pin || await lookupSeedPinRow(sql, cleanPin), { decodeText: false });
    const rawMatches = sanitizeVisualMatches(dbCached.matches, { decodeText: false });
    visualSearchCache.set(cacheKey, { matches: rawMatches, seed_pin: rawSeedPin });
    return {
      success: true,
      pin_id: cleanPin,
      matches: sanitizeVisualMatches(rawMatches),
      seed_pin: sanitizeSeedPin(rawSeedPin),
      cached: true
    };
  }

  const { value, cached } = await visualSearchCache.getOrFetchWithMeta(
    cacheKey,
    async () => {
      let pinRow = await lookupSeedPinRow(sql, cleanPin);

      if (!pinRow?.title) {
        let pinRes;
        try {
          pinRes = await pinterestFetch(`https://www.pinterest.com/pin/${cleanPin}/`, {
            headers: PINTEREST_PAGE_HEADERS,
            signal: AbortSignal.timeout(6000)
          });
          if (pinRes.ok) {
            const html = await pinRes.text();
            const ext = extractPinData(html, cleanPin);
            if (ext) {
              pinRow = markWireDecoded({
                pin_id: cleanPin,
                title: ext.title || ext.seo_title || ext.alt_text || '',
                domain: ext.domain || '',
                image_url: ext.image_url || null,
                save_count: Number(ext.saves || 0)
              });
            }
          }
        } catch (err) {
          console.warn(`[fetchVisualSearchLens] Fallback pin HTML fetch warning for pin ${cleanPin}:`, err.message);
        } finally {
          if (pinRes?.body && !pinRes.bodyUsed) await pinRes.body.cancel().catch(() => {});
        }
      }

      let rawResults = [];
      let matchProvenance = 'visual_live_lens';

      if (cookie && String(cookie).trim()) {
        let vRes;
        try {
          const visualUrl = `https://www.pinterest.com/resource/VisualLiveSearchResource/get/?source_url=${encodeURIComponent(`/pin/${cleanPin}/`)}&data=${encodeURIComponent(JSON.stringify({ options: { pin_id: cleanPin }, context: {} }))}`;
          const vHeaders = getStandardPinterestHeaders({
            zone: 'AUTH_COOKIE',
            cookie,
            referer: `https://www.pinterest.com/pin/${cleanPin}/`,
            extra: { 'x-pinterest-pws-handler': 'www/pin/[id].js' }
          });
          vRes = await pinterestFetch(visualUrl, { zone: 'AUTH_COOKIE', cookie, headers: vHeaders, timeoutMs: 8000 });
          if (vRes.ok) {
            const vData = await vRes.json();
            rawResults = vData?.resource_response?.data?.results || [];
          }
        } catch (_) {
        } finally {
          if (vRes?.body && !vRes.bodyUsed) await vRes.body.cancel().catch(() => {});
        }
      }

      if (!rawResults || rawResults.length === 0) {
        matchProvenance = 'contextual_text_fallback';
        let searchQueryStr = (pinRow?.title && !/^\d+$/.test(pinRow.title.trim())) ? pinRow.title.trim() : '';
        if (!searchQueryStr && pinRow?.domain) searchQueryStr = pinRow.domain;
        if (!searchQueryStr) return { success: true, pin_id: cleanPin, seed_pin: sanitizeSeedPin(pinRow, { decodeText: false }), matches: [] };

        const searchQuery = encodeURIComponent(searchQueryStr);
        const url = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=${encodeURIComponent(`/search/pins/?q=${searchQueryStr}`)}&data=${encodeURIComponent(JSON.stringify({ options: { query: searchQueryStr, scope: 'pins', page_size: 20 }, context: {} }))}`;
        const headers = getStandardPinterestHeaders({
          zone: 'AUTH_COOKIE',
          cookie,
          referer: `https://www.pinterest.com/search/pins/?q=${searchQuery}`,
          extra: { 'x-pinterest-pws-handler': 'www/search/pins.js' }
        });

        let res;
        try {
          res = await pinterestFetch(url, { zone: 'AUTH_COOKIE', cookie, headers, timeoutMs: 8000 });
          if (res.status === 401 || res.status === 412) {
            if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
            const guestHeaders = getStandardPinterestHeaders({
              zone: 'ZERO_COOKIE',
              referer: `https://www.pinterest.com/search/pins/?q=${searchQuery}`,
              extra: { 'x-pinterest-pws-handler': 'www/search/pins.js' }
            });
            res = await pinterestFetch(url, { zone: 'ZERO_COOKIE', headers: guestHeaders, timeoutMs: 8000 });
          }
          if (res.ok) {
            const data = await res.json();
            rawResults = data?.resource_response?.data?.results || [];
          }
        } catch (err) {
          console.warn('[fetchVisualSearchLens] Contextual search fallback error:', err.message);
        } finally {
          if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
        }
      }

      try {
        const matches = [];
        const seen = new Set([cleanPin]);
        const seedWords = (pinRow?.title || '').toLowerCase().split(/\s+/).filter((w) => w.length > 3);

        for (const item of rawResults) {
          if (!item || item.type !== 'pin' || item.format === 'Related Interests') continue;
          const cleanMatchId = extractCanonicalNumericPinId(item);
          if (!cleanMatchId || seen.has(cleanMatchId)) continue;
          seen.add(cleanMatchId);

          const rawTitle = String(extractPinTitle(item) || '');
          const decodedTitleForMatch = decodeHtmlEntities(rawTitle);
          if (decodedTitleForMatch === 'Explore featured boards') continue;
          const rawImg = item.images?.['736x']?.url || item.images?.orig?.url || item.images?.['474x']?.url || item.images?.['236x']?.url || null;
          const img = sanitizeHttpUrl(String(rawImg || ''));
          if (!img) continue;
          let domain = item.domain || '';
          if (!domain && item.link) {
            try { domain = new URL(item.link).hostname; } catch (_) {}
          }

          const saves = Math.max(Number(item.aggregated_pin_data?.aggregated_stats?.saves || 0), Number(item.save_count || 0));
          const isSameDomain = Boolean(domain && pinRow?.domain && domain.toLowerCase() === pinRow.domain.toLowerCase());
          const itemWords = decodedTitleForMatch.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
          const overlap = seedWords.filter((w) => itemWords.includes(w)).length;
          const isTemplateMatch = !isSameDomain && seedWords.length > 0 && (overlap / seedWords.length) >= 0.4;

          const similarityType = isSameDomain ? 'DOMAIN_CLONE' : (isTemplateMatch ? 'TEMPLATE_CLONE' : 'VISUAL_SEARCH_MATCH');
          const similarityBadge = isSameDomain ? 'Competitor Clone' : (isTemplateMatch ? 'Template Match' : 'Similar Match');

          matches.push({
            pin_id: cleanMatchId,
            title: rawTitle,
            image_url: img,
            domain,
            destination_url: sanitizeHttpUrl(String(item.link || '')),
            save_count: saves,
            similarity_type: similarityType,
            similarity_badge: similarityBadge,
            provenance: matchProvenance
          });
        }

        const rawSeedPin = sanitizeSeedPin(pinRow, { decodeText: false });
        const rawMatches = sanitizeVisualMatches(matches, { decodeText: false });
        await setCachedVisualSearchMatches(sql, cleanPin, rawMatches, 7, wsOpts, rawSeedPin);
        return { success: true, pin_id: cleanPin, seed_pin: rawSeedPin, matches: rawMatches };
      } catch (err) {
        console.warn(`[!] fetchVisualSearchLens error for pin ${cleanPin}:`, err.message);
        return { success: false, pin_id: cleanPin, matches: [], error: err.message };
      }
    },
    { shouldCache: (val) => Boolean(val?.success && Array.isArray(val.matches) && val.matches.length > 0) }
  );

  if (!value?.success) return value;
  return { ...value, seed_pin: sanitizeSeedPin(value.seed_pin), matches: sanitizeVisualMatches(value.matches), cached };
}
