/**
 * src/modules/keywords/trends-interest.mjs
 *
 * Pinterest `InterestResource/get` taxonomy, search-volume, and collage resolver (`< 320 LOC`).
 * Delegates uncapped related-interests fan-out to `./trends-related-interests.mjs` (0 cycles).
 * Persists discovered related interests & ideas pivots into `keyword_expansions` when `sql` is supplied.
 */

import { getStandardPinterestHeaders, pinterestFetch } from '../../core/pinterest/index.mjs';
import {
  normalizeTrendCountry,
  clearTrendsTermImagesCache,
  fetchTrendsTermImages
} from '../../core/pinterest/trends-client.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { getTrendsCacheEntry, setTrendsCacheEntry, isPgProgrammingError } from './trends-cache.mjs';
import { persistInterestExpansions } from './expansion-engine.mjs';
import {
  PINTEREST_FANOUT_CONCURRENCY,
  slugifyInterestTerm,
  clearRelatedInterestsCache,
  fetchKeywordRelatedInterestsWith
} from './trends-related-interests.mjs';

export { normalizeTrendCountry, PINTEREST_FANOUT_CONCURRENCY, slugifyInterestTerm };

const INTEREST_CACHE_MAX = 500;
const INTEREST_TTL_MS = 2 * 60 * 60 * 1000;
const interestCache = new TtlSingleflightCache({ maxEntries: INTEREST_CACHE_MAX, defaultTtlMs: INTEREST_TTL_MS });

const INTEREST_NEGATIVE_CACHE_MAX = 800;
const INTEREST_NEGATIVE_TTL_MS = 20 * 60 * 1000;
const interestNegativeCache = new TtlSingleflightCache({
  maxEntries: INTEREST_NEGATIVE_CACHE_MAX,
  defaultTtlMs: INTEREST_NEGATIVE_TTL_MS
});

const DEFAULT_INTEREST_TIMEOUT_MS = 3500;

export function clearInterestVolumeCaches() {
  interestCache.clear();
  interestNegativeCache.clear();
  clearRelatedInterestsCache();
  clearTrendsTermImagesCache();
}

function buildCombinedAbortSignal(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal.reason || timeoutSignal.reason);
  if (externalSignal.aborted || timeoutSignal.aborted) {
    onAbort();
    return controller.signal;
  }
  externalSignal.addEventListener('abort', onAbort, { once: true });
  timeoutSignal.addEventListener('abort', onAbort, { once: true });
  return controller.signal;
}

/**
 * Fetch official Pinterest Interest / Annotation metrics (`InterestResource/get`, ZERO_COOKIE).
 * Returns ALL `seo_related_objects` and ALL `ideas_pivots` with ZERO truncation caps.
 */
export async function fetchPinterestInterestVolume(term, options = {}) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm) return null;
  const slug = slugifyInterestTerm(cleanTerm);
  if (!slug) return null;
  const forceRefresh = Boolean(options?.force || options?.refresh);

  if (forceRefresh) {
    interestNegativeCache.delete(slug);
  } else if (interestNegativeCache.has(slug)) {
    return null;
  }

  const externalSignal = options?.signal || null;
  if (externalSignal?.aborted) return null;

  const timeoutMs = Math.max(500, Math.min(15000, Number(options?.timeoutMs) || DEFAULT_INTEREST_TIMEOUT_MS));
  const fetchImpl = typeof options?.fetchImpl === 'function' ? options.fetchImpl : pinterestFetch;

  const result = await interestCache.getOrFetch(
    slug,
    async () => {
      if (externalSignal?.aborted) return null;
      const encodedSlug = encodeURIComponent(slug);
      const headers = getStandardPinterestHeaders({
        zone: 'ZERO_COOKIE',
        referer: `https://www.pinterest.com/ideas/${encodedSlug}/`,
        extraHeaders: {
          'x-pinterest-pws-handler': 'www/ideas/[interest_url_name]/[interest_id].js'
        }
      });

      const dataParam = encodeURIComponent(JSON.stringify({
        options: { interest: slug, field_set_key: 'ideas_hub' },
        context: {}
      }));
      const url = `https://www.pinterest.com/resource/InterestResource/get/?source_url=%2Fideas%2F${encodedSlug}%2F&data=${dataParam}`;

      let res;
      try {
        res = await fetchImpl(url, {
          zone: 'ZERO_COOKIE',
          headers,
          signal: buildCombinedAbortSignal(timeoutMs, externalSignal)
        });

        // `pinterestFetch` already records 429/403 on the shared breaker & AIMD controller — never double-trip here.
        if (res.status === 429 || res.status === 403) {
          return null;
        }
        if (res.status === 404) {
          interestNegativeCache.set(slug, true, { ttlMs: INTEREST_NEGATIVE_TTL_MS });
          return null;
        }
        if (!res.ok) return null;
        const json = await res.json();
        const data = json?.resource_response?.data;
        const rawInterestId = String(data?.id || '').trim();
        const isOfficialInterest = Boolean(
          data &&
          typeof data === 'object' &&
          !Array.isArray(data) &&
          /^\d+$/.test(rawInterestId) &&
          !/^0+$/.test(rawInterestId)
        );
        if (!isOfficialInterest) {
          interestNegativeCache.set(slug, true, { ttlMs: INTEREST_NEGATIVE_TTL_MS });
          return null;
        }

        interestNegativeCache.delete(slug);
        const rawRelated = Array.isArray(data.seo_related_interests) ? data.seo_related_interests : [];
        const rawPivots = Array.isArray(data.ideas_klp_pivots) ? data.ideas_klp_pivots : [];

        const rawBreadcrumbs = Array.isArray(data.seo_breadcrumbs) ? data.seo_breadcrumbs : [];
        const breadcrumbLinks = rawBreadcrumbs
          .map((b) => {
            if (typeof b === 'string') {
              const label = b.trim();
              if (!label) return null;
              const bSlug = slugifyInterestTerm(label);
              return { name: label, url: bSlug ? `https://www.pinterest.com/ideas/${encodeURIComponent(bSlug)}/` : null, id: null };
            }
            if (!b || typeof b !== 'object') return null;
            const label = String(b.name || b.key || '').trim();
            if (!label) return null;
            const bId = String(b.id || b.interest_id || '').trim();
            const safeId = /^\d+$/.test(bId) && !/^0+$/.test(bId) ? bId : null;
            const rawUrl = sanitizeHttpUrl(String(b.url || ''), { allowRelative: true });
            const bSlug = slugifyInterestTerm(b.url_name || b.key || label);
            const resolvedUrl = rawUrl
              ? (rawUrl.startsWith('/') ? `https://www.pinterest.com${rawUrl}` : rawUrl)
              : (bSlug ? (safeId ? `https://www.pinterest.com/ideas/${encodeURIComponent(bSlug)}/${safeId}/` : `https://www.pinterest.com/ideas/${encodeURIComponent(bSlug)}/`) : null);
            return { name: label, url: resolvedUrl, id: safeId };
          })
          .filter(Boolean);

        return {
          success: true,
          id: rawInterestId,
          key: String(data.key || cleanTerm),
          url_name: slugifyInterestTerm(data.url_name || slug) || slug,
          internal_search_count: Number(data.internal_search_count || 0),
          feed_update_time: data.feed_update_time || null,
          seo_breadcrumbs: breadcrumbLinks.map((b) => b.name),
          seo_breadcrumb_links: breadcrumbLinks,
          seo_related_interests: rawRelated.map((r) => String(r.name || r.key || '')).filter(Boolean),
          seo_related_objects: rawRelated.map((r) => {
            const rawName = String(r.name || r.key || '');
            const rawKey = String(r.key || r.name || '');
            const rawRelId = String(r.id || r.origin_interest_id || '').trim();
            const safeRelId = /^\d+$/.test(rawRelId) ? rawRelId : '';
            const fallbackSlug = encodeURIComponent(slugifyInterestTerm(rawKey) || rawKey.replace(/\s+/g, '-'));
            const fallbackUrl = safeRelId ? `/ideas/${fallbackSlug}/${safeRelId}/` : `/ideas/${fallbackSlug}/`;
            return {
              name: rawName,
              key: rawKey,
              id: safeRelId,
              url: sanitizeHttpUrl(String(r.url || ''), { allowRelative: true }) || fallbackUrl
            };
          }),
          ideas_pivots: rawPivots.map((p) => {
            const safePivotUrl = sanitizeHttpUrl(String(p.pivot_url || ''), { allowRelative: true });
            const rawTail = safePivotUrl ? (safePivotUrl.split('/').filter(Boolean).pop() || '') : '';
            const safePivotId = /^\d+$/.test(rawTail) ? rawTail : '';
            return {
              label: p.pivot_display_text != null ? String(p.pivot_display_text) : p.pivot_display_text,
              full_name: p.pivot_full_name != null ? String(p.pivot_full_name) : p.pivot_full_name,
              url: safePivotUrl,
              id: safePivotId
            };
          })
        };
      } catch (_) {
        return null;
      } finally {
        if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      }
    },
    { forceRefresh, shouldCache: (val) => Boolean(val) }
  );

  if (result && typeof options?.sql === 'function') {
    await persistInterestExpansions(options.sql, {
      workspaceId: options.workspaceId || 1,
      folderId: options.folderId ?? null,
      clusterId: options.clusterId ?? null,
      seedKeywordId: options.seedKeywordId ?? null,
      seedTerm: cleanTerm,
      relatedInterests: result.seo_related_objects || [],
      ideasPivots: (result.ideas_pivots || []).map((p) => ({
        name: p.full_name || p.label,
        id: p.id,
        url: p.url
      })),
      hopDepth: options.hopDepth ?? 1,
      country: options.country || 'US'
    }).catch((err) => {
      if (isPgProgrammingError(err)) throw err;
      console.warn('[trends-interest] persistInterestExpansions failed:', redactSecrets(err?.message || String(err)));
    });
  }

  return result;
}

/**
 * Fetch complete Related Interests and Sub-Niche Additions/Pivots for a keyword (UNCAPPED).
 */
export async function fetchKeywordRelatedInterests(term, mode = 'both', options = {}) {
  return await fetchKeywordRelatedInterestsWith(fetchPinterestInterestVolume, term, mode, options);
}

export async function fetchPinterestTrendsCollage(term, country = 'US', options = {}) {
  const sql = typeof options?.sql === 'function' ? options.sql : null;
  const skipCacheWrite = options?.skipCacheWrite === true;
  return await fetchTrendsTermImages(term, country, {
    force: Boolean(options?.force || options?.refresh),
    signal: options?.signal || null,
    timeoutMs: options?.timeoutMs,
    fetchImpl: options?.fetchImpl,
    readCache: sql
      ? async (cleanTerm, safeCountry) => {
          const hit = await getTrendsCacheEntry(sql, { cacheKind: 'term_images', country: safeCountry, filterKey: cleanTerm });
          return hit.hit && Array.isArray(hit.payload?.images) ? hit.payload.images : null;
        }
      : null,
    writeCache: (sql && !skipCacheWrite)
      ? async (cleanTerm, safeCountry, images) => {
          await setTrendsCacheEntry(sql, {
            cacheKind: 'term_images',
            country: safeCountry,
            filterKey: cleanTerm,
            payload: { images },
            ttlSeconds: 21600
          });
        }
      : null
  });
}
