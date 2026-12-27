/**
 * src/modules/keywords/trends-interest.mjs
 *
 * Pinterest `InterestResource/get` taxonomy, search-volume, and collage resolver (`<= 418 LOC`).
 * Persists mapped & definitively-unmapped taxonomy entries into `public.pinterest_interest_taxonomy`
 * (`country = 'US'`) with strict anti-poisoning on transient failures.
 * Delegates uncapped related-interests fan-out to `./trends-related-interests.mjs` (0 cycles);
 * definitive outcomes write through to global/cluster knowledge via `./taxonomy-knowledge-ssot.mjs`.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { isCircuitBreakerOpenError } from '../../http/circuit-breaker-guard.mjs';
import { getStandardPinterestHeaders, pinterestFetch } from '../../core/pinterest/index.mjs';
import { normalizeTrendCountry, clearTrendsTermImagesCache, fetchTrendsTermImages } from '../../core/pinterest/trends-client.mjs';
import { normalizePinterestInterestId, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import {
  unpackCompactBreadcrumbs,
  unpackCompactRelatedInterests,
  unpackCompactIdeasPivots
} from '../../domain/taxonomy-diet.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { cancelResponseBody, readBoundedResponseJson } from '../../lib/bounded-response.mjs';
import { registerWorkspaceCache } from '../../lib/cache-registry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import {
  INTEREST_TAXONOMY_CACHE_KIND,
  getTrendsCacheEntry,
  setTrendsCacheEntry,
  getInterestTaxonomyCacheEntry,
  setInterestTaxonomyCacheEntry,
  isInterestTaxonomyFresh
} from './trends-cache.mjs';
import { persistInterestExpansions } from './expansion-engine.mjs';
import {
  clearRelatedInterestsCache,
  fetchKeywordRelatedInterestsWith
} from './trends-related-interests.mjs';
import { persistTermKnowledgeWriteThrough } from './taxonomy-knowledge-ssot.mjs';

export { normalizeTrendCountry };

const interestCache = registerWorkspaceCache(
  'interestTaxonomyMemoryCache',
  new TtlSingleflightCache({ maxEntries: 500, maxBytes: 6 * 1024 * 1024, defaultTtlMs: 2 * 60 * 60 * 1000 }),
  { scope: 'trends', workspaceScoped: false }
);
const INTEREST_NEGATIVE_TTL_MS = 20 * 60 * 1000;
const interestNegativeCache = registerWorkspaceCache(
  'interestNegativeCache',
  new TtlSingleflightCache({ maxEntries: 800, maxBytes: 1 * 1024 * 1024, defaultTtlMs: INTEREST_NEGATIVE_TTL_MS }),
  { scope: 'trends', workspaceScoped: false }
);
const DEFAULT_INTEREST_TIMEOUT_MS = 3500;
const writeThroughKnowledge = (sql, cleanTerm, live, o) => persistTermKnowledgeWriteThrough(sql, [{ ...live.cachePayload, keyword: cleanTerm }], {
  country: o.country || 'US', workspaceId: o.workspaceId ?? null, folderId: o.folderId ?? null, clusterId: o.clusterId ?? null
});

export function clearInterestVolumeCachesForTest() {
  interestCache.clear();
  interestNegativeCache.clear();
  clearRelatedInterestsCache();
  clearTrendsTermImagesCache();
}

function buildCombinedAbortSignal(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([timeoutSignal, externalSignal]);
  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal.reason || timeoutSignal.reason);
  if (externalSignal.aborted || timeoutSignal.aborted) { onAbort(); return controller.signal; }
  externalSignal.addEventListener('abort', onAbort, { once: true });
  timeoutSignal.addEventListener('abort', onAbort, { once: true });
  return controller.signal;
}

function parseExplicitSearchVolume(raw) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { volume: null, hasExplicit: false };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return { volume: null, hasExplicit: false };
  return { volume: Math.round(n), hasExplicit: true };
}

function makeUnmappedOutcome(cleanTerm, slug, reason) {
  return {
    outcome: 'unmapped', reason, data: null,
    cachePayload: {
      mapped: false, slug, interest_id: null, name: cleanTerm, url_name: null, canonical_url: null,
      search_volume: null, has_explicit_volume: false, seo_breadcrumbs: [], seo_breadcrumb_links: [],
      related_interests: [], ideas_pivots: [], reason
    }
  };
}

function makeTransientOutcome(status, reason) {
  return { outcome: 'transient_error', status, reason, data: null, cachePayload: null };
}

function hydrateMappedFromTaxonomyCache(payload, cleanTerm, slug) {
  const rawId = normalizePinterestInterestId(payload?.interest_id ?? payload?.id);
  if (!rawId) return null;
  const urlName = slugifyInterestTerm(payload.url_name || slug) || slug;
  const canonicalUrl = sanitizeHttpUrl(String(payload.canonical_url || '')) || `https://www.pinterest.com/ideas/${encodeURIComponent(urlName)}/${rawId}/`;
  const { seo_breadcrumbs: unpackedCrumbs, seo_breadcrumb_links: breadcrumbLinks } = unpackCompactBreadcrumbs(
    payload.seo_breadcrumb_links ?? payload.breadcrumbs, payload.seo_breadcrumbs, { decode: false }
  );
  const seoBreadcrumbs = Array.isArray(payload.seo_breadcrumbs) && payload.seo_breadcrumbs.length > 0 ? payload.seo_breadcrumbs : unpackedCrumbs;
  const seoRelatedObjects = unpackCompactRelatedInterests(payload.related_interests, { decode: false });
  const ideasPivots = unpackCompactIdeasPivots(payload.ideas_pivots, { decode: false });
  const name = String(payload.name || payload.key || cleanTerm);
  const rawCachedVol = payload.search_volume !== undefined ? payload.search_volume : payload.internal_search_count;
  const parsedVol = parseExplicitSearchVolume(rawCachedVol);
  const legacyUnverifiedZero = parsedVol.volume === 0 && payload.has_explicit_volume !== true;
  const searchVolume = legacyUnverifiedZero ? null : parsedVol.volume;
  const hasExplicitVolume = legacyUnverifiedZero ? false : parsedVol.hasExplicit;
  return {
    success: true, found: true, id: rawId, interest_id: rawId, key: name, name, url_name: urlName,
    canonical_url: canonicalUrl, internal_search_count: searchVolume, search_volume: searchVolume,
    has_explicit_volume: hasExplicitVolume, feed_update_time: payload.feed_update_time || null,
    seo_breadcrumbs: seoBreadcrumbs, seo_breadcrumb_links: breadcrumbLinks,
    seo_related_interests: seoRelatedObjects.map((r) => r.name).filter(Boolean),
    seo_related_objects: seoRelatedObjects, ideas_pivots: ideasPivots,
    cached: true, cache_source: INTEREST_TAXONOMY_CACHE_KIND
  };
}

function parseMappedInterestData(data, rawInterestId, cleanTerm, slug) {
  const rawRelated = Array.isArray(data.seo_related_interests) ? data.seo_related_interests : [];
  const rawPivots = Array.isArray(data.ideas_klp_pivots) ? data.ideas_klp_pivots : [];
  const rawBreadcrumbs = Array.isArray(data.seo_breadcrumbs) ? data.seo_breadcrumbs : [];

  const breadcrumbLinks = rawBreadcrumbs.map((b) => {
    if (typeof b === 'string') {
      const label = b.trim();
      if (!label) return null;
      const bSlug = slugifyInterestTerm(label);
      return { name: label, url: bSlug ? `https://www.pinterest.com/ideas/${encodeURIComponent(bSlug)}/` : null, id: null };
    }
    if (!b || typeof b !== 'object') return null;
    const label = String(b.name || b.key || '').trim();
    if (!label) return null;
    const safeId = normalizePinterestInterestId(b.id ?? b.interest_id);
    const rawUrl = sanitizeHttpUrl(String(b.url || ''), { allowRelative: true });
    const bSlug = slugifyInterestTerm(b.url_name || b.key || label);
    const resolvedUrl = rawUrl
      ? (rawUrl.startsWith('/') ? `https://www.pinterest.com${rawUrl}` : rawUrl)
      : (bSlug ? (safeId ? `https://www.pinterest.com/ideas/${encodeURIComponent(bSlug)}/${safeId}/` : `https://www.pinterest.com/ideas/${encodeURIComponent(bSlug)}/`) : null);
    return { name: label, url: resolvedUrl, id: safeId };
  }).filter(Boolean);

  const urlName = slugifyInterestTerm(data.url_name || slug) || slug;
  const canonicalUrl = `https://www.pinterest.com/ideas/${encodeURIComponent(urlName)}/${rawInterestId}/`;
  const seoBreadcrumbs = breadcrumbLinks.map((b) => b.name);
  const seoRelatedObjects = rawRelated.map((r) => {
    const rawName = String(r.name || r.key || '');
    const rawKey = String(r.key || r.name || '');
    const safeRelId = normalizePinterestInterestId(r.id ?? r.origin_interest_id) || '';
    const fallbackSlug = encodeURIComponent(slugifyInterestTerm(rawKey) || rawKey.replace(/\s+/g, '-'));
    return {
      name: rawName, key: rawKey, id: safeRelId,
      url: sanitizeHttpUrl(String(r.url || ''), { allowRelative: true }) || (safeRelId ? `/ideas/${fallbackSlug}/${safeRelId}/` : `/ideas/${fallbackSlug}/`)
    };
  });
  const ideasPivots = rawPivots.map((p) => {
    const safePivotUrl = sanitizeHttpUrl(String(p.pivot_url || ''), { allowRelative: true });
    const rawTail = safePivotUrl ? (safePivotUrl.split('/').filter(Boolean).pop() || '') : '';
    return {
      label: p.pivot_display_text != null ? String(p.pivot_display_text) : p.pivot_display_text,
      full_name: p.pivot_full_name != null ? String(p.pivot_full_name) : p.pivot_full_name,
      url: safePivotUrl, id: normalizePinterestInterestId(rawTail) || ''
    };
  });
  const parsedVol = parseExplicitSearchVolume(data.internal_search_count);
  const searchVolume = parsedVol.volume;
  const hasExplicitVolume = parsedVol.hasExplicit;
  const key = String(data.key || cleanTerm);
  const name = String(data.name || data.key || cleanTerm);

  return {
    mapped: {
      success: true, found: true, id: rawInterestId, interest_id: rawInterestId, key, name,
      url_name: urlName, canonical_url: canonicalUrl, internal_search_count: searchVolume,
      search_volume: searchVolume, has_explicit_volume: hasExplicitVolume,
      feed_update_time: data.feed_update_time || null, seo_breadcrumbs: seoBreadcrumbs,
      seo_breadcrumb_links: breadcrumbLinks,
      seo_related_interests: rawRelated.map((r) => String(r.name || r.key || '')).filter(Boolean),
      seo_related_objects: seoRelatedObjects, ideas_pivots: ideasPivots
    },
    cachePayload: {
      mapped: true, slug, interest_id: rawInterestId, name, url_name: urlName,
      canonical_url: canonicalUrl, search_volume: searchVolume, has_explicit_volume: hasExplicitVolume,
      feed_update_time: data.feed_update_time || null, seo_breadcrumbs: seoBreadcrumbs,
      seo_breadcrumb_links: breadcrumbLinks, related_interests: seoRelatedObjects, ideas_pivots: ideasPivots
    }
  };
}

const SOFT_BLOCK_PATH_RE = /^\/(login|challenge|auth|captcha|checkpoint|block|error)(\/|$)/i;

function inspectInterestRedirectTarget(rawTarget) {
  const raw = String(rawTarget || '').trim();
  if (!raw) return 'other';
  let parsed;
  try { parsed = new URL(raw, 'https://www.pinterest.com'); } catch (_) { return 'soft_block'; }
  const host = String(parsed.hostname || '').toLowerCase();
  if (host !== 'pinterest.com' && !host.endsWith('.pinterest.com')) return 'soft_block';
  const pathname = String(parsed.pathname || '');
  if (/^\/(resource\/InterestResource|ideas)\//i.test(pathname)) return 'idea';
  if (SOFT_BLOCK_PATH_RE.test(pathname)) return 'soft_block';
  return /^\/(search|explore)(\/|$)/i.test(pathname) ? 'non_idea' : 'other';
}

async function fetchLiveInterestOutcome(slug, cleanTerm, { timeoutMs, externalSignal, fetchImpl }) {
  if (externalSignal?.aborted) return makeTransientOutcome(null, 'aborted');
  const encodedSlug = encodeURIComponent(slug);
  const headers = getStandardPinterestHeaders({
    zone: 'ZERO_COOKIE',
    referer: `https://www.pinterest.com/ideas/${encodedSlug}/`,
    extraHeaders: { 'x-pinterest-pws-handler': 'www/ideas/[interest_url_name]/[interest_id].js' }
  });
  const dataParam = encodeURIComponent(JSON.stringify({ options: { interest: slug, field_set_key: 'ideas_hub' }, context: {} }));
  const url = `https://www.pinterest.com/resource/InterestResource/get/?source_url=%2Fideas%2F${encodedSlug}%2F&data=${dataParam}`;

  let res;
  try {
    res = await fetchImpl(url, { zone: 'ZERO_COOKIE', headers, signal: buildCombinedAbortSignal(timeoutMs, externalSignal) });

    if (res.status >= 300 && res.status < 400) {
      const kind = inspectInterestRedirectTarget(res.headers?.get?.('location') || '');
      if (kind === 'soft_block') return makeTransientOutcome(403, 'soft_block_redirect');
      if (kind === 'non_idea') return makeUnmappedOutcome(cleanTerm, slug, 'redirect_non_idea');
      return makeTransientOutcome(res.status, `http_${res.status}`);
    }
    if (res.redirected && res.url) {
      const kind = inspectInterestRedirectTarget(res.url);
      if (kind === 'soft_block') return makeTransientOutcome(403, 'soft_block_redirect');
      if (kind === 'non_idea') return makeUnmappedOutcome(cleanTerm, slug, 'redirect_non_idea');
      if (kind !== 'idea') return makeTransientOutcome(403, 'soft_block_redirect');
    }
    if (res.status === 404) return makeUnmappedOutcome(cleanTerm, slug, 'http_404');
    if (res.status === 429 || res.status === 401 || res.status === 403 || res.status >= 500 || !res.ok) {
      return makeTransientOutcome(res.status, `http_${res.status}`);
    }
    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
      return makeTransientOutcome(res.status, 'html_challenge');
    }

    let json;
    try { json = await readBoundedResponseJson(res, 2 * 1024 * 1024); } catch (readErr) {
      return makeTransientOutcome(res.status, readErr?.code === 'RESPONSE_TOO_LARGE' ? 'response_too_large' : 'parse_error');
    }
    if (!json || typeof json !== 'object' || Array.isArray(json) || !Object.prototype.hasOwnProperty.call(json, 'resource_response')) return makeTransientOutcome(res.status, 'invalid_payload');
    const rr = json.resource_response;
    if (!rr || typeof rr !== 'object' || Array.isArray(rr)) return makeTransientOutcome(res.status, 'invalid_payload');
    const rrStatus = Number(rr.http_status);
    if (Number.isFinite(rrStatus) && rrStatus === 404) return makeUnmappedOutcome(cleanTerm, slug, 'http_404');
    if (Number.isFinite(rrStatus) && rrStatus >= 400) return makeTransientOutcome(rrStatus, 'resource_error');
    if (String(rr.status || '').trim().toLowerCase() === 'failure' || (rr.error !== undefined && rr.error !== null)) {
      const errStatus = Number(rr?.error?.http_status);
      const errCode = String(rr?.code || rr?.error?.code || '');
      if ((Number.isFinite(errStatus) && errStatus === 404) || /not_found/i.test(errCode)) return makeUnmappedOutcome(cleanTerm, slug, 'resource_not_found');
      return makeTransientOutcome((Number.isFinite(errStatus) && errStatus > 0) ? errStatus : 429, 'resource_failure_envelope');
    }

    const data = rr.data;
    const rawInterestId = (data && typeof data === 'object' && !Array.isArray(data)) ? normalizePinterestInterestId(data.id) : null;
    if (!rawInterestId) return makeUnmappedOutcome(cleanTerm, slug, 'missing_interest_id');

    const { mapped, cachePayload } = parseMappedInterestData(data, rawInterestId, cleanTerm, slug);
    return { outcome: 'mapped', data: mapped, cachePayload };
  } catch (err) {
    if (isCircuitBreakerOpenError(err)) {
      return makeTransientOutcome(429, 'circuit_breaker_open');
    }
    return makeTransientOutcome(err?.status || null, err?.name || 'network_error');
  } finally {
    await cancelResponseBody(res);
  }
}

/**
 * Resolves a Pinterest Interest taxonomy node with typed tri-state outcome:
 * `'mapped' | 'unmapped' | 'transient_error'`.
 * Persists `pinterest_interest_taxonomy` rows (`country = 'US'`) ONLY on definitive
 * `'mapped'` or `'unmapped'` outcomes — NEVER on transient failures (anti-poisoning).
 */
export async function fetchPinterestInterestTaxonomyOutcome(term, options = {}) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  const slug = cleanTerm ? slugifyInterestTerm(cleanTerm) : '';
  if (!cleanTerm || !slug) {
    return { outcome: 'unmapped', found: false, transient_error: false, http_status: null, slug: '', reason: 'empty_term', data: null, cached: false };
  }

  const sql = typeof options?.sql === 'function' ? options.sql : null;
  const cc = normalizeTrendCountry(options?.country, { defaultCountry: 'US' }) || 'US';
  const memKey = `${cc}:${slug}`;
  const forceRefresh = Boolean(options?.force || options?.refresh);
  const refreshDays = options?.refreshDays !== undefined ? options.refreshDays : 7;
  const skipCacheWrite = options?.skipCacheWrite === true;
  const persistExpansions = options?.persistExpansions !== false;
  const externalSignal = options?.signal || null;

  if (sql && !forceRefresh) {
    const dbEntry = await getInterestTaxonomyCacheEntry(sql, slug, { country: cc });
    const isFresh = dbEntry.hit && isInterestTaxonomyFresh(dbEntry.updated_at, refreshDays, {
      mapped: dbEntry.payload?.mapped !== false, unmappedRefreshDays: options?.unmappedRefreshDays ?? null
    });
    if (isFresh) {
      if (dbEntry.payload?.mapped === true) {
        const hydrated = hydrateMappedFromTaxonomyCache(dbEntry.payload, cleanTerm, slug);
        if (hydrated) return { outcome: 'mapped', found: true, transient_error: false, http_status: null, slug, data: hydrated, cached: true, cache_source: INTEREST_TAXONOMY_CACHE_KIND };
      } else if (dbEntry.payload?.mapped === false) {
        return { outcome: 'unmapped', found: false, transient_error: false, http_status: null, slug, reason: dbEntry.payload?.reason || 'cached_unmapped', data: null, cached: true, cache_source: INTEREST_TAXONOMY_CACHE_KIND };
      }
    }
  }

  if (!sql) {
    if (forceRefresh) interestNegativeCache.delete(memKey);
    else {
      if (interestNegativeCache.has(memKey)) return { outcome: 'unmapped', found: false, transient_error: false, http_status: null, slug, reason: 'memory_negative_cache', data: null, cached: true };
      const memHit = interestCache.get(memKey);
      if (memHit) return { outcome: 'mapped', found: true, transient_error: false, http_status: null, slug, data: memHit, cached: true };
    }
  }
  if (externalSignal?.aborted) return { outcome: 'transient_error', found: false, transient_error: true, http_status: null, slug, status: null, reason: 'aborted', data: null, cached: false };

  const timeoutMs = Math.max(500, Math.min(15000, Number(options?.timeoutMs) || DEFAULT_INTEREST_TIMEOUT_MS));
  const fetchImpl = typeof options?.fetchImpl === 'function' ? options.fetchImpl : pinterestFetch;
  const posEpoch = interestCache.captureEpochSnapshot(memKey);
  const negEpoch = interestNegativeCache.captureEpochSnapshot(memKey);
  const live = await interestCache.runSingleflight(`live:${memKey}`, () =>
    fetchLiveInterestOutcome(slug, cleanTerm, { timeoutMs, externalSignal, fetchImpl })
  );

  if (live.outcome === 'mapped') {
    if (interestNegativeCache.isEpochSnapshotValid(memKey, negEpoch)) interestNegativeCache.delete(memKey);
    interestCache.set(memKey, live.data, { epochSnapshot: posEpoch });
    if (sql && !skipCacheWrite && await setInterestTaxonomyCacheEntry(sql, slug, live.cachePayload, { country: cc })) await writeThroughKnowledge(sql, cleanTerm, live, { ...options, country: cc });
    if (sql && persistExpansions) {
      await persistInterestExpansions(sql, {
        workspaceId: options.workspaceId || 1, folderId: options.folderId ?? null, clusterId: options.clusterId ?? null,
        seedKeywordId: options.seedKeywordId ?? null, seedTerm: cleanTerm,
        relatedInterests: live.data.seo_related_objects || [],
        ideasPivots: (live.data.ideas_pivots || []).map((p) => ({ name: p.full_name || p.label, id: p.id, url: p.url })),
        hopDepth: options.hopDepth ?? 1, country: cc
      }).catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        console.warn('[trends-interest] persistInterestExpansions failed:', redactSecrets(err?.message || String(err)));
      });
    }
    return { outcome: 'mapped', found: true, transient_error: false, http_status: 200, slug, data: live.data, cached: false };
  }
  if (live.outcome === 'unmapped') {
    interestNegativeCache.set(memKey, true, { ttlMs: INTEREST_NEGATIVE_TTL_MS, epochSnapshot: negEpoch });
    if (sql && !skipCacheWrite && await setInterestTaxonomyCacheEntry(sql, slug, live.cachePayload, { country: cc })) await writeThroughKnowledge(sql, cleanTerm, live, { ...options, country: cc });
    return { outcome: 'unmapped', found: false, transient_error: false, http_status: null, slug, reason: live.reason, data: null, cached: false };
  }

  const httpStatus = live.status || null;
  return { outcome: 'transient_error', found: false, transient_error: true, http_status: httpStatus, slug, status: httpStatus, reason: live.reason || 'transient_error', data: null, cached: false };
}

/**
 * Fetch official Pinterest Interest / Annotation metrics (`InterestResource/get`, ZERO_COOKIE).
 * Returns ALL `seo_related_objects` and ALL `ideas_pivots` with ZERO truncation caps.
 */
export async function fetchPinterestInterestVolume(term, options = {}) {
  const res = await fetchPinterestInterestTaxonomyOutcome(term, options);
  return res.outcome === 'mapped' ? res.data : null;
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
          await setTrendsCacheEntry(sql, { cacheKind: 'term_images', country: safeCountry, filterKey: cleanTerm, payload: { images }, ttlSeconds: 21600 });
        }
      : null
  });
}
