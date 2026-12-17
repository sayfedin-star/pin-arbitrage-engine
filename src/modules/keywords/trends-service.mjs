/**
 * Pinterest Trends & 52-Week Seasonality Service (`< 500 LOC`)
 * Queries official live REST endpoints on `trends.pinterest.com` (Zero Cookie Required),
 * persists cache entries into `public.trends_cache`, and records related/rising terms in `public.keyword_expansions`.
 */

import crypto from 'node:crypto';
import { pinterestFetch } from '../../core/pinterest/index.mjs';
import { buildTrendsApiHeaders, computeTrendsCurveChanges } from '../../core/pinterest/trends-client.mjs';
import { sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { Semaphore } from '../../utils.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { trendsCache, registerWorkspaceCache } from '../../lib/cache-registry.mjs';
import { redactKeyword, redactText } from '../../lib/ci-redaction.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { getTrendsCacheEntry, setTrendsCacheEntry, isPgProgrammingError } from './trends-cache.mjs';
import { persistInterestExpansions, persistTrendsExpansions } from './expansion-engine.mjs';
import { buildCanonicalTaxonomyChain } from './taxonomy-service.mjs';
import {
  PINTEREST_FANOUT_CONCURRENCY, normalizeTrendCountry, clearInterestVolumeCaches,
  fetchPinterestInterestVolume, fetchKeywordRelatedInterests, fetchPinterestTrendsCollage
} from './trends-interest.mjs';
import {
  sanitizePopularPinsList, backfillCollageImagesFromPopularPins,
  buildEffectivePopularPins, fetchPinterestTrendsPopularPins,
  syncPopularPinsHistory, loadKeywordPopularPinsHistory
} from './trends-popular-pins.mjs';

export {
  PINTEREST_FANOUT_CONCURRENCY, normalizeTrendCountry, clearInterestVolumeCaches,
  fetchPinterestInterestVolume, fetchKeywordRelatedInterests,
  fetchPinterestTrendsPopularPins
};

const VELOCITY_CACHE_MAX = 500;
const VELOCITY_TTL_MS = 60 * 60 * 1000;
const MAX_BATCH_VELOCITY_TERMS = 25;
const velocityCache = registerWorkspaceCache(
  'trendsVelocityCache',
  new TtlSingleflightCache({ maxEntries: VELOCITY_CACHE_MAX, defaultTtlMs: VELOCITY_TTL_MS }),
  { scope: 'trends', workspaceScoped: false }
);

function resolveSafeTrendCountry(country, fallback = 'US') {
  return normalizeTrendCountry(country, { defaultCountry: fallback }) || fallback;
}

async function readSettledJson(settled) {
  if (settled?.status !== 'fulfilled' || !settled.value) return null;
  if (settled.value.ok) {
    try { return await settled.value.json(); } catch (_) { return null; }
  }
  if (settled.value.body) await settled.value.body.cancel().catch(() => {});
  return null;
}

function logNonFatalPg(label, fallback = undefined) {
  return (err) => {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-service] ${label}:`, redactSecrets(err?.message || String(err)));
    return fallback;
  };
}

function sanitizeTrendsPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const out = sanitizeWireMetadata(payload);
  const rawPop = Array.isArray(payload.popular_pins)
    ? sanitizePopularPinsList(payload.popular_pins, { term: payload.term || '' })
    : [];
  out.collage_images = backfillCollageImagesFromPopularPins(out.collage_images, rawPop, 9);
  const effective = buildEffectivePopularPins(rawPop, out.collage_images, out.term || '', { decodeText: false });
  out.popular_pins = effective;
  out.effective_popular_pins = effective;
  return out;
}

/**
 * Batch resolve authentic 30-day trending velocity from official Pinterest 52-week curves.
 */
export async function fetchPinterestBatchVelocity(seedQuery, terms = [], country = 'US') {
  const safeCountry = resolveSafeTrendCountry(country, 'US');
  const encodedCountry = encodeURIComponent(safeCountry);
  const cleanSeed = String(seedQuery || '').trim().toLowerCase();
  const normalizedTerms = Array.from(new Set(
    (Array.isArray(terms) ? terms : []).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)
  )).slice(0, MAX_BATCH_VELOCITY_TERMS);
  if (normalizedTerms.length === 0) return new Map();

  const parseItemVelocity = (item) => {
    if (!item || !item.term) return null;
    const counts = Array.isArray(item.counts) ? item.counts : [];
    if (counts.length === 0) {
      return { weekly_change: null, monthly_change: null, yearly_change: null, velocity_30d: null, counts: [], hasPrediction: false };
    }
    const { weekly_change: weekly, monthly_change: monthly, yearly_change: yearly } = computeTrendsCurveChanges(counts);
    return { weekly_change: weekly, monthly_change: monthly, yearly_change: yearly, velocity_30d: monthly, counts, hasPrediction: Boolean(item.hasPrediction) };
  };

  const cachedResult = new Map();
  const missingTerms = [];
  for (const term of normalizedTerms) {
    const cached = velocityCache.get(`${term}_${safeCountry}`);
    if (cached) cachedResult.set(term, cached);
    else missingTerms.push(term);
  }
  if (missingTerms.length === 0) return cachedResult;

  const sortedTermsKey = [...normalizedTerms].sort().join('|');
  const termsDigest = crypto.createHash('sha256').update(sortedTermsKey).digest('hex').slice(0, 16);
  const inflightKey = `batch:${cleanSeed}_${safeCountry}_${termsDigest}`;
  const batchEpoch = velocityCache.captureEpochSnapshot(inflightKey);
  const fetchedEntries = await velocityCache.runSingleflight(inflightKey, async () => {
    const localMap = new Map(cachedResult);
    const headers = buildTrendsApiHeaders();

    if (cleanSeed && cleanSeed.length >= 2) {
      let res;
      try {
        const url = `https://trends.pinterest.com/prefix_match/?query=${encodeURIComponent(cleanSeed)}&country=${encodedCountry}`;
        res = await pinterestFetch(url, { zone: 'ZERO_COOKIE', headers, timeoutMs: 6000 });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data)) {
            for (const item of data) {
              const t = String(item.term || '').trim().toLowerCase();
              const parsed = parseItemVelocity(item);
              if (t && parsed) {
                velocityCache.set(`${t}_${safeCountry}`, parsed, { epochSnapshot: batchEpoch });
                if (normalizedTerms.includes(t)) localMap.set(t, parsed);
              }
            }
          }
        }
      } catch (_) {
      } finally {
        if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      }
    }

    const stillMissing = normalizedTerms.filter((t) => !localMap.has(t) && t.length <= 40 && !t.includes('|')).slice(0, 12);
    if (stillMissing.length > 0) {
      const velocitySem = new Semaphore(PINTEREST_FANOUT_CONCURRENCY);
      await Promise.allSettled(stillMissing.map((mTerm) => velocitySem.run(async () => {
        let mRes;
        try {
          const url = `https://trends.pinterest.com/prefix_match/?query=${encodeURIComponent(mTerm)}&country=${encodedCountry}`;
          mRes = await pinterestFetch(url, { zone: 'ZERO_COOKIE', headers, timeoutMs: 3000 });
          if (mRes.ok) {
            const data = await mRes.json();
            if (Array.isArray(data) && data.length > 0) {
              const exact = data.find((x) => String(x?.term || '').trim().toLowerCase() === mTerm) || null;
              const parsed = exact ? parseItemVelocity(exact) : null;
              if (parsed) {
                velocityCache.set(`${mTerm}_${safeCountry}`, parsed, { epochSnapshot: batchEpoch });
                localMap.set(mTerm, parsed);
              }
            }
          }
        } catch (_) {
        } finally {
          if (mRes?.body && !mRes.bodyUsed) await mRes.body.cancel().catch(() => {});
        }
      })));
    }
    return Array.from(localMap.entries());
  });

  return new Map(Array.isArray(fetchedEntries) ? fetchedEntries : []);
}

/**
 * Fetches 52-week Trends data, reading/writing `public.trends_cache` and persisting
 * related terms + interest expansions into `public.keyword_expansions` when `options.sql` is supplied.
 */
export async function fetchPinterestTrends(term, country = 'US', force = false, options = {}) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm || cleanTerm.length < 2) {
    return { success: false, error: 'Query term must be at least 2 characters' };
  }
  const safeCountry = normalizeTrendCountry(country, { defaultCountry: 'US' });
  if (!safeCountry) {
    return { success: false, error: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' };
  }
  const encodedCountry = encodeURIComponent(safeCountry);
  const sql = typeof options?.sql === 'function' ? options.sql : null;
  const includeCollage = options?.includeCollage !== false;
  const skipCacheWrite = options?.skipCacheWrite === true;
  const readOnly = options?.readOnly === true;
  const shouldPersistExpansions = options?.persistExpansions !== undefined
    ? Boolean(options.persistExpansions)
    : !readOnly;

  if (sql && !force) {
    const dbCache = await getTrendsCacheEntry(sql, { cacheKind: 'term_trends', country: safeCountry, filterKey: cleanTerm });
    if (dbCache.hit && dbCache.payload?.success) {
      let cachedPayload = { ...dbCache.payload };
      const existingCollage = Array.isArray(cachedPayload.collage_images)
        ? backfillCollageImagesFromPopularPins(cachedPayload.collage_images, [], 9)
        : [];
      if (existingCollage.length === 0 && includeCollage) {
        const healedRaw = await fetchPinterestTrendsCollage(cleanTerm, safeCountry, {
          sql,
          force: false,
          skipCacheWrite: skipCacheWrite || readOnly,
          signal: options?.signal || null
        }).catch(logNonFatalPg('trends_collage heal failed', []));
        const healedImages = backfillCollageImagesFromPopularPins(healedRaw, [], 9);
        if (healedImages.length > 0) {
          cachedPayload = { ...cachedPayload, collage_images: healedImages };
          if (!skipCacheWrite && !readOnly) {
            await setTrendsCacheEntry(sql, {
              cacheKind: 'term_trends', country: safeCountry, filterKey: cleanTerm, payload: cachedPayload, ttlSeconds: 21600
            }).catch(logNonFatalPg('trends_cache collage heal failed'));
          }
        }
      }
      if (options?.seedKeywordId && Array.isArray(cachedPayload.collage_images) && cachedPayload.collage_images.length > 0 && !readOnly && !skipCacheWrite) {
        await syncPopularPinsHistory(sql, {
          keywordId: options.seedKeywordId, term: cleanTerm, country: safeCountry, collageImages: cachedPayload.collage_images
        }).catch(logNonFatalPg('popular pins history sync failed'));
      }
      if (options?.seedKeywordId) {
        const histPins = await loadKeywordPopularPinsHistory(sql, {
          keywordId: options.seedKeywordId, country: safeCountry, term: cachedPayload.term || cleanTerm
        }).catch(logNonFatalPg('popular pins history load failed', []));
        if (Array.isArray(histPins) && histPins.length > 0) cachedPayload = { ...cachedPayload, popular_pins: histPins };
      }
      return { ...sanitizeTrendsPayload(cachedPayload), cached: true, cache_source: 'trends_cache' };
    }
  }

  const cacheKey = `${cleanTerm}_${safeCountry}`;
  let { value, cached } = await trendsCache.getOrFetchWithMeta(
    cacheKey,
    async () => {
      try {
        const headers = buildTrendsApiHeaders();
        const prefixUrl = `https://trends.pinterest.com/prefix_match/?query=${encodeURIComponent(cleanTerm)}&country=${encodedCountry}`;
        const relatedUrl = `https://trends.pinterest.com/related_terms/?requestTerm=${encodeURIComponent(cleanTerm)}&country=${encodedCountry}`;
        const today = new Date().toISOString().slice(0, 10);
        const demoUrl = `https://trends.pinterest.com/demographics/?terms=${encodeURIComponent(cleanTerm)}&country=${encodedCountry}&end_date=${today}&days=365`;

        const [prefixRes, relatedRes, interestData, demoRes, collageList] = await Promise.allSettled([
          pinterestFetch(prefixUrl, { zone: 'ZERO_COOKIE', headers, signal: AbortSignal.timeout(7000) }),
          pinterestFetch(relatedUrl, { zone: 'ZERO_COOKIE', headers, signal: AbortSignal.timeout(7000) }),
          fetchPinterestInterestVolume(cleanTerm, {
            sql,
            force: Boolean(force),
            signal: options?.signal || null,
            skipCacheWrite: skipCacheWrite || readOnly,
            persistExpansions: false
          }),
          pinterestFetch(demoUrl, { zone: 'ZERO_COOKIE', headers, signal: AbortSignal.timeout(7000) }),
          includeCollage
            ? fetchPinterestTrendsCollage(cleanTerm, safeCountry, { sql, force: Boolean(force), skipCacheWrite: skipCacheWrite || readOnly })
            : Promise.resolve([])
        ]);

        let primaryCounts = [];
        let matchedTerm = cleanTerm;
        const prefixData = await readSettledJson(prefixRes);
        if (Array.isArray(prefixData) && prefixData.length > 0) {
          const exact = prefixData.find((p) => String(p?.term || '').trim().toLowerCase() === cleanTerm) || null;
          if (exact) {
            primaryCounts = Array.isArray(exact.counts) ? exact.counts : [];
            matchedTerm = String(exact.term || '').trim() || cleanTerm;
          }
        }

        let relatedTrends = [];
        const relatedData = await readSettledJson(relatedRes);
        if (Array.isArray(relatedData)) {
          relatedTrends = relatedData.map((r) => ({
            term: r.term,
            counts: Array.isArray(r.counts) ? r.counts : [],
            hasPrediction: Boolean(r.hasPrediction)
          }));
          if (primaryCounts.length === 0) {
            const exactInRelated = relatedData.find((r) => String(r?.term || '').trim().toLowerCase() === cleanTerm);
            if (exactInRelated && Array.isArray(exactInRelated.counts)) primaryCounts = exactInRelated.counts;
          }
        }

        let peakIndex = 0; let peakVal = 0; let sum = 0; let avgCount = 0;
        let latestCount = null; let prevCount = null; let momentumDelta = null;
        if (primaryCounts.length > 0) {
          primaryCounts.forEach((val, idx) => { const v = Number(val || 0); sum += v; if (v > peakVal) { peakVal = v; peakIndex = idx; } });
          avgCount = Math.round(sum / (primaryCounts.length || 1));
          latestCount = primaryCounts[primaryCounts.length - 1] ?? 0;
          prevCount = primaryCounts.length >= 2 ? primaryCounts[primaryCounts.length - 2] : latestCount;
          momentumDelta = latestCount - prevCount;
        }

        const interestInfo = interestData.status === 'fulfilled' ? interestData.value : null;
        const exactSearchCount = interestInfo?.internal_search_count || 0;
        let demographics = null;
        const demoJson = await readSettledJson(demoRes);
        const termDist = demoJson?.term_distributions?.[cleanTerm] || demoJson?.term_distributions?.[matchedTerm];
        if (termDist && (termDist.age_distribution || termDist.gender_distribution)) {
          const ageDist = termDist.age_distribution || {};
          const genderDist = termDist.gender_distribution || {};
          const parsePct = (val) => Math.round(Number(val || 0) * 100);
          const fmt = (pct) => (pct < 5 && pct > 0 ? '<5%' : `${pct}%`);
          const [fPct, mPct, uPct] = [parsePct(genderDist.female), parsePct(genderDist.male), parsePct(genderDist.unspecified)];
          demographics = {
            gender: { female_pct: fPct, female_display: fmt(fPct), male_pct: mPct, male_display: fmt(mPct), unspecified_pct: uPct, unspecified_display: fmt(uPct) },
            age: ['18-24', '25-34', '35-44', '45-49', '50-54', '55-64', '65+'].map((group) => ({ group, pct: parsePct(ageDist[group]), display_pct: fmt(parsePct(ageDist[group])) }))
          };
        }

        const hasAnyTrendData = Boolean(
          primaryCounts.length > 0 || relatedTrends.length > 0 || interestInfo || demographics ||
          (collageList.status === 'fulfilled' && Array.isArray(collageList.value) && collageList.value.length > 0)
        );
        const allUpstreamErrored =
          (prefixRes.status === 'rejected' || !prefixRes.value?.ok) &&
          (relatedRes.status === 'rejected' || !relatedRes.value?.ok) &&
          (demoRes.status === 'rejected' || !demoRes.value?.ok) &&
          (interestData.status === 'rejected' || !interestData.value) &&
          !hasAnyTrendData;
        const curveChanges = computeTrendsCurveChanges(primaryCounts);

        return {
          success: true, ...(allUpstreamErrored ? { degraded: true } : {}),
          term: matchedTerm, country: safeCountry, counts_52_weeks: primaryCounts,
          current_index: latestCount, peak_index: peakIndex, peak_value: peakVal, average_index: avgCount, momentum_delta: momentumDelta,
          weekly_change: curveChanges.weekly_change, monthly_change: curveChanges.monthly_change, yearly_change: curveChanges.yearly_change,
          estimated_volume: exactSearchCount > 0 ? exactSearchCount : null, exact_volume: exactSearchCount || null,
          interest_found: Boolean(interestInfo?.found), annotation_id: interestInfo?.id || null,
          category_tree: interestInfo?.seo_breadcrumbs || [], category_tree_links: interestInfo?.seo_breadcrumb_links || [],
          related_interests: interestInfo?.seo_related_interests || [], related_interest_objects: interestInfo?.seo_related_objects || [],
          ideas_pivots: interestInfo?.ideas_pivots || [], feed_update_time: interestInfo?.feed_update_time || null,
          related_trends: relatedTrends, demographics,
          collage_images: (collageList.status === 'fulfilled' && Array.isArray(collageList.value)) ? collageList.value : []
        };
      } catch (err) {
        if (isPgProgrammingError(err)) throw err;
        console.warn(`[fetchPinterestTrends] Error for ${redactKeyword(cleanTerm)}:`, redactSecrets(redactText(err?.message || String(err), { keywords: [cleanTerm] })));
        return { success: false, error: redactSecrets(err?.message || String(err)) };
      }
    },
    { forceRefresh: Boolean(force), shouldCache: (val) => Boolean(val?.success && val?.degraded !== true) }
  );

  if (!value?.success) return value;

  let trendsExpansionsUpserted = 0;
  if (sql && value.degraded !== true) {
    if (!skipCacheWrite) {
      await setTrendsCacheEntry(sql, {
        cacheKind: 'term_trends', country: safeCountry, filterKey: cleanTerm, payload: value, ttlSeconds: 21600
      }).catch(logNonFatalPg('trends_cache write failed'));
      if (!readOnly && Array.isArray(value.collage_images) && value.collage_images.length > 0) {
        await syncPopularPinsHistory(sql, {
          keywordId: options.seedKeywordId ?? null,
          term: value.term || cleanTerm,
          country: safeCountry,
          collageImages: value.collage_images
        }).catch(logNonFatalPg('popular pins history sync failed'));
      }
    }
    if (options?.seedKeywordId) {
      const histPins = await loadKeywordPopularPinsHistory(sql, {
        keywordId: options.seedKeywordId, country: safeCountry, term: value.term || cleanTerm
      }).catch(logNonFatalPg('popular pins history load failed', []));
      if (Array.isArray(histPins) && histPins.length > 0) {
        value = { ...value, popular_pins: histPins };
      }
    }

    const syncedVol = Math.round(Number(value.exact_volume || 0));
    if (value.interest_found && syncedVol > 0 && !readOnly && !skipCacheWrite) {
      try {
        const rawCrumbs = Array.isArray(value.category_tree_links) && value.category_tree_links.length > 0
          ? value.category_tree_links
          : (Array.isArray(value.category_tree) ? value.category_tree : []);
        const chain = buildCanonicalTaxonomyChain(rawCrumbs, {
          keyword: value.term || cleanTerm,
          interestId: value.annotation_id || null,
          searchVolume: syncedVol
        });
        await sql`
          UPDATE tracked_keywords
          SET
            search_volume = ${syncedVol},
            interest_id = COALESCE(${value.annotation_id || null}, interest_id),
            seo_breadcrumbs = CASE
              WHEN ${chain.length > 0} THEN ${jsonbParam(sql, chain)}
              ELSE seo_breadcrumbs
            END,
            taxonomy_checked_at = NOW(),
            updated_at = NOW()
          WHERE LOWER(BTRIM(keyword)) = ${cleanTerm};
        `;
      } catch (syncErr) {
        if (isPgProgrammingError(syncErr)) throw syncErr;
        console.warn('[trends-service] tracked_keywords volume sync warning:', redactSecrets(syncErr?.message || String(syncErr)));
      }
    }

    if (shouldPersistExpansions && Array.isArray(value.related_trends) && value.related_trends.length > 0) {
      const trUp = await persistTrendsExpansions(sql, {
        workspaceId: options.workspaceId || 1,
        folderId: options.folderId ?? null,
        seedKeywordId: options.seedKeywordId ?? null,
        seedTerm: cleanTerm,
        items: value.related_trends.map((rt) => ({
          term: rt.term,
          expansion_score: Array.isArray(rt.counts) && rt.counts.length > 0 ? Number(rt.counts[rt.counts.length - 1] || 0) : 0
        })),
        sourceType: 'trends_related',
        country: safeCountry
      }).catch(logNonFatalPg('persistTrendsExpansions failed', { upserted_count: 0 }));
      trendsExpansionsUpserted += Number(trUp?.upserted_count || 0);
    }

    const interestObjects = Array.isArray(value.related_interest_objects) && value.related_interest_objects.length > 0
      ? value.related_interest_objects
      : (value.related_interests || []);
    if (shouldPersistExpansions && (interestObjects.length > 0 || (Array.isArray(value.ideas_pivots) && value.ideas_pivots.length > 0))) {
      const intUp = await persistInterestExpansions(sql, {
        workspaceId: options.workspaceId || 1,
        folderId: options.folderId ?? null,
        seedKeywordId: options.seedKeywordId ?? null,
        seedTerm: cleanTerm,
        relatedInterests: interestObjects,
        ideasPivots: (value.ideas_pivots || []).map((p) => ({ name: p.full_name || p.label, id: p.id, url: p.url })),
        country: safeCountry
      }).catch(logNonFatalPg('persistInterestExpansions failed', { upserted_count: 0 }));
      trendsExpansionsUpserted += Number(intUp?.upserted_count || 0);
    }
  }

  return { ...sanitizeTrendsPayload(value), cached, expansions_upserted: trendsExpansionsUpserted };
}
