/**
 * src/modules/newborn/stage0-taxonomy-hydrator.mjs
 *
 * Layer-4a Stage-0 DB-First Batch Taxonomy Hydration (`<= 210 NL`).
 * Resolves all run keywords in 1 batch SQL query against
 * `pinterest_interest_taxonomy WHERE country = $c AND slug = ANY($slugs)`,
 * fetches ONLY missing/expired slugs via Zone-B (zero-cookie) `InterestResource/get`,
 * and writes definitive results straight back to `pinterest_interest_taxonomy`.
 */

import { Semaphore } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { normalizePinterestInterestId, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { unpackCompactIdeasPivots, unpackCompactRelatedInterests } from '../../domain/taxonomy-diet.mjs';
import { setInterestTaxonomyCacheBatch } from '../keywords/trends-cache.mjs';
import { reconcileTrackedKeywordsFromTaxonomy } from '../keywords/taxonomy-service.mjs';
import { NewbornCookieRouter } from './cookie-router.mjs';
import { IDEAS_HANDLER, buildIdeaResourceUrl } from './surface-ideas-metadata.mjs';

const DEFAULT_FETCH_CONCURRENCY = 6;

function normalizeCountryCode(raw) {
  const cc = String(raw || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(cc) ? cc : 'US';
}

function isRowFresh(expiresAt, nowMs) {
  if (!expiresAt) return true;
  const expMs = expiresAt instanceof Date ? expiresAt.getTime() : Date.parse(String(expiresAt));
  return !Number.isFinite(expMs) || expMs > nowMs;
}

function unpackDbTaxonomyRow(row) {
  const interestId = row?.mapped === true ? normalizePinterestInterestId(row?.interest_id) : null;
  const mapped = Boolean(row?.mapped === true && interestId);
  return {
    slug: String(row?.slug || '').trim(),
    mapped,
    interest_id: interestId,
    name: String(row?.name || '').trim(),
    url_name: String(row?.url_name || row?.slug || '').trim(),
    canonical_url: row?.canonical_url ? String(row.canonical_url).trim() : null,
    search_volume: row?.search_volume != null ? Number(row.search_volume) : null,
    ideas_pivots: mapped ? unpackCompactIdeasPivots(row?.ideas_pivots, { decode: false }) : [],
    related_interests: mapped ? unpackCompactRelatedInterests(row?.related_interests, { decode: false }) : []
  };
}

async function fetchMissingInterestZoneB(router, slug, { signal = null } = {}) {
  const sourceUrl = `/ideas/${encodeURIComponent(slug)}/`;
  const url = buildIdeaResourceUrl('InterestResource', sourceUrl, { interest: slug, field_set_key: 'ideas_hub' });
  const res = await router.requestJson(url, {
    zone: 'ZERO_COOKIE',
    endpointKey: 'interest_resource',
    sourceUrl,
    handler: IDEAS_HANDLER,
    signal
  }).catch((err) => ({ ok: false, status: 0, error: err?.message || 'network_error' }));

  const status = Number(res?.status || 0);
  const errMsg = String(res?.error || '').toLowerCase();
  const isTransient = Boolean(
    !res?.ok && (
      status === 0 || status === 429 || status === 403 || status >= 500 ||
      errMsg.includes('circuit') || errMsg.includes('timeout') || errMsg.includes('abort') || errMsg.includes('network')
    )
  );
  if (isTransient) return { definitive: false, entry: null, persistRow: null };

  const data = res?.data?.resource_response?.data || res?.data?.data || null;
  const interestId = normalizePinterestInterestId(data?.id);
  if (!res?.ok || !data || typeof data !== 'object' || Array.isArray(data) || !interestId) {
    return {
      definitive: true,
      entry: { slug, mapped: false, interest_id: null, name: '', url_name: slug, canonical_url: null, search_volume: null, ideas_pivots: [], related_interests: [] },
      persistRow: { slug, payload: { mapped: false, slug } }
    };
  }

  const urlName = String(data.url_name || slug).trim() || slug;
  const canonicalUrl = `https://www.pinterest.com/ideas/${encodeURIComponent(urlName)}/${encodeURIComponent(interestId)}/`;
  const rawVol = data.internal_search_count !== undefined ? data.internal_search_count : data.search_count;
  const hasExplicit = rawVol !== undefined && rawVol !== null && rawVol !== '' && Number.isFinite(Number(rawVol)) && Number(rawVol) >= 0;
  const searchVolume = hasExplicit ? Math.round(Number(rawVol)) : null;
  const rawPivots = Array.isArray(data.ideas_klp_pivots) ? data.ideas_klp_pivots : [];
  const rawRelated = Array.isArray(data.seo_related_interests) ? data.seo_related_interests : [];

  const ideasPivots = rawPivots
    .map((p) => {
      const pivotUrl = String(p?.pivot_url || '').trim();
      const pivotId = normalizePinterestInterestId(pivotUrl.split('/').filter(Boolean).pop());
      return {
        label: String(p?.pivot_display_text || '').trim(),
        full_name: String(p?.pivot_full_name || '').trim(),
        url: pivotUrl,
        id: pivotId || ''
      };
    })
    .filter((p) => p.full_name || p.label);

  const relatedInterests = rawRelated
    .map((r) => {
      const relId = normalizePinterestInterestId(r?.id ?? r?.origin_interest_id);
      const relName = String(r?.name || r?.key || '').trim();
      const relSlug = slugifyInterestTerm(r?.url_name || r?.key || relName);
      return {
        name: relName,
        key: String(r?.key || relName).trim(),
        id: relId || '',
        url: String(r?.url || (relSlug ? (relId ? `/ideas/${relSlug}/${relId}/` : `/ideas/${relSlug}/`) : '')).trim()
      };
    })
    .filter((r) => r.name);

  const displayName = String(data.seo_canonical_display_name || data.name || data.key || slug).trim();
  const entry = {
    slug, mapped: true, interest_id: interestId, name: displayName, url_name: urlName,
    canonical_url: canonicalUrl, search_volume: searchVolume, ideas_pivots: ideasPivots, related_interests: relatedInterests
  };
  const persistRow = {
    slug,
    payload: {
      mapped: true, slug, interest_id: interestId, name: displayName, url_name: urlName,
      canonical_url: canonicalUrl, search_volume: searchVolume, has_explicit_volume: hasExplicit,
      seo_breadcrumb_links: Array.isArray(data.seo_breadcrumbs) ? data.seo_breadcrumbs : [],
      related_interests: relatedInterests, ideas_pivots: ideasPivots
    }
  };
  return { definitive: true, entry, persistRow };
}

/**
 * DB-first batch taxonomy hydration:
 * 1 batch SQL query against `pinterest_interest_taxonomy WHERE country = $c AND slug = ANY($slugs)`,
 * live Zone-B `InterestResource/get` strictly for missing/expired slugs, and 1 batch write-back.
 */
export async function hydrateStage0TaxonomyBatch(sql, keywords = [], {
  country = 'US',
  router = null,
  env = null,
  fetchConcurrency = DEFAULT_FETCH_CONCURRENCY,
  nowMs = Date.now(),
  signal = null
} = {}) {
  const taxonomyBySlug = new Map();
  const cc = normalizeCountryCode(country);
  const slugSet = new Set();
  for (const kw of (Array.isArray(keywords) ? keywords : [])) {
    const slug = slugifyInterestTerm(kw).slice(0, 255);
    if (slug) slugSet.add(slug);
  }
  const uniqueSlugs = Array.from(slugSet).sort();
  if (uniqueSlugs.length === 0) {
    return { taxonomyBySlug, dbHitCount: 0, liveFetchedCount: 0, persistedCount: 0, missingCount: 0 };
  }

  let dbHitCount = 0;
  if (typeof sql === 'function') {
    const dbRows = await sql`
      SELECT slug, mapped, interest_id, name, url_name, canonical_url,
             search_volume, has_explicit_volume, breadcrumbs,
             related_interests, ideas_pivots, expires_at
      FROM pinterest_interest_taxonomy
      WHERE country = ${cc}
        AND slug = ANY(${uniqueSlugs}::text[]);
    `.catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      return [];
    });
    for (const row of (Array.isArray(dbRows) ? dbRows : [])) {
      const s = String(row?.slug || '').trim();
      if (!s || !isRowFresh(row?.expires_at, nowMs)) continue;
      taxonomyBySlug.set(s, unpackDbTaxonomyRow(row));
      dbHitCount += 1;
    }
  }

  const missingSlugs = uniqueSlugs.filter((s) => !taxonomyBySlug.has(s));
  let liveFetchedCount = 0;
  let persistedCount = 0;

  if (missingSlugs.length > 0) {
    const zoneBRouter = router || new NewbornCookieRouter({
      rawCookie: '',
      ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {})
    });
    const sem = new Semaphore(Math.max(1, Math.min(10, Math.floor(Number(fetchConcurrency) || DEFAULT_FETCH_CONCURRENCY))));
    const toPersist = [];

    await Promise.all(missingSlugs.map((slug) => sem.run(async () => {
      if (signal?.aborted) return;
      const fetched = await fetchMissingInterestZoneB(zoneBRouter, slug, { signal });
      liveFetchedCount += 1;
      if (fetched.definitive && fetched.entry) {
        taxonomyBySlug.set(slug, fetched.entry);
        if (fetched.persistRow) toPersist.push(fetched.persistRow);
      }
    })));

    if (typeof sql === 'function' && toPersist.length > 0) {
      persistedCount = await setInterestTaxonomyCacheBatch(sql, toPersist, { country: cc });
    }
  }

  if (typeof sql === 'function' && taxonomyBySlug.size > 0) {
    await reconcileTrackedKeywordsFromTaxonomy(sql, {
      country: cc,
      slugs: Array.from(taxonomyBySlug.keys())
    }).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      return 0;
    });
  }

  return { taxonomyBySlug, dbHitCount, liveFetchedCount, persistedCount, missingCount: missingSlugs.length };
}
